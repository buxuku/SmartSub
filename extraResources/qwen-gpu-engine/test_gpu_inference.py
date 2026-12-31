"""No checkpoints, CUDA or external services required."""
import os
import tempfile
import unittest
from itertools import product
from unittest.mock import Mock, patch

import numpy as np
import torch

import canary_gpu_engine as canary
import firered2_gpu_engine as firered


class CanaryTests(unittest.TestCase):
    def test_default_dtype_requires_native_bfloat16(self):
        resolve = canary._resolve_device_and_dtype
        with (patch.object(torch.cuda, 'is_available', return_value=True),
              patch.object(torch.cuda, 'is_bf16_supported', return_value=False) as bf16):
            self.assertEqual(resolve('cuda', 'bfloat16'), ('cuda:0', torch.float16))
            bf16.assert_called_once_with(including_emulation=False)
            bf16.return_value = True
            self.assertEqual(resolve('cuda', 'bfloat16'), ('cuda:0', torch.bfloat16))
            self.assertEqual(resolve('cuda', 'float16'), ('cuda:0', torch.float16))
            self.assertEqual(resolve('cuda', 'float32'), ('cuda:0', torch.float32))

    def test_audio_perception_mixed_precision(self):
        cfg = dict(n_layers=1, d_model=16, n_heads=2, subsampling_conv_channels=4, pos_emb_max_len=32)
        audio = torch.randn(2, 3200)
        lengths = torch.tensor([3200, 2200])
        for dtype in (torch.float32, torch.float16, torch.bfloat16):
            with self.subTest(dtype=dtype):
                frontend = canary._AudioPerception(cfg, 8).to(dtype=dtype).eval()
                frontend.preprocessor.fb.uniform_(0.01, 0.1)
                frontend.preprocessor.window.copy_(torch.hann_window(400))
                feats, _ = frontend.preprocessor(audio, lengths)
                self.assertEqual(feats.dtype, torch.float32)
                embeddings, out_lengths = frontend(audio, lengths)
                self.assertEqual(embeddings.dtype, dtype)
                self.assertTrue(torch.isfinite(embeddings).all())
                self.assertEqual(out_lengths.tolist(), [3, 2])


class FireRedTests(unittest.TestCase):
    def test_untrusted_checkpoint_cannot_reach_from_pretrained(self):
        upstream = Mock()
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.dict('sys.modules', {'fireredasr2s.fireredasr2.asr': upstream}),
        ):
            for arch, file, size in [('firered2-aed', 'model.pth.tar', 1024),
                                     ('firered2-llm', 'asr_encoder.pth.tar', 1472)]:
                with open(os.path.join(folder, file), 'wb') as f:
                    f.write(bytes(size))
                with self.assertRaisesRegex(firered.EngineError, 'Untrusted FireRed checkpoint'):
                    firered.preload({'model_dir': folder, 'arch': arch, 'device': 'cpu'})
            upstream.FireRedAsr2.from_pretrained.assert_not_called()

    def run_batch(self, results, batch_size=3):
        model = Mock()
        model.transcribe.side_effect = results
        chunks = [(i, i + 1, np.zeros(16000), (i + 1) / 3) for i in range(3)]
        params = {'audio_file': __file__, 'model_dir': os.path.dirname(__file__), 'batch_size': batch_size}
        self.events = []
        with patch.object(firered, '_get_firered2_model', return_value=(model, 'float32')), \
                patch.object(firered, '_iter_speech_segments', return_value=chunks):
            return firered.transcribe(params, lambda k, v: self.events.append((k, v)), lambda: False)

    def test_short_fallback_tail_keeps_audio_and_real_timestamps(self):
        chunk_size = 25 * 16000
        limits = [('firered2-aed', 400), ('firered2-llm', 1040)]
        # Whole files, ordinary tails, and tails just beyond the batch boundary.
        cases = product(limits, (0, 1, 2), (0, 160, 399, 400, 1039, 1040), (False, True))
        for (arch, minimum), full, tail, vad in cases:
            with self.subTest(arch=arch, full=full, tail=tail, vad=vad):
                audio = np.full(full * chunk_size + tail, 0.25, dtype=np.float32)
                inputs = []

                def decode(ids, waves):
                    for _, wav in waves:
                        inputs.append(wav)
                        # Upstream: 25 ms fbank with 10 ms stride, 4x Conformer,
                        # then the LLM adapter discards unpaired encoder frames.
                        frames = 1 + (len(wav) - 400) // 160
                        encoded = (frames + 3) // 4
                        self.assertGreaterEqual(encoded // 2 if arch == 'firered2-llm' else encoded, 1)
                    return [{'uttid': uid, 'text': uid, 'timestamp': [[uid, 0, 30]]} for uid in ids]

                model = Mock()
                model.transcribe.side_effect = decode
                params = {'audio_file': __file__, 'model_dir': os.path.dirname(__file__), 'arch': arch,
                          'batch_size': 2, 'vad': vad, 'vad_model': __file__ + '.missing'}
                blocks = (audio[i:i + chunk_size] for i in range(0, len(audio), chunk_size))
                with (patch.object(firered, '_get_firered2_model', return_value=(model, 'float32')),
                      patch('qwen_gpu_engine._iter_audio_chunks_16k', return_value=(len(audio), blocks))):
                    output = firered.transcribe(params, lambda *_: None, lambda: False)

                segments = output['segments']
                if not len(audio):
                    model.transcribe.assert_not_called()
                    self.assertFalse(segments)
                    continue
                sizes = [chunk_size] * full
                if full and tail < minimum:
                    sizes[-1] += tail
                else:
                    sizes.append(max(minimum, tail))
                self.assertEqual(model.transcribe.call_count, (len(sizes) + 1) // 2)
                self.assertEqual([len(wav) for wav in inputs], sizes)
                samples = np.concatenate(inputs)
                self.assertTrue(np.all(samples[:len(audio)] == 8192))
                self.assertTrue(np.all(samples[len(audio):] == 0))
                self.assertEqual(len(segments), len(inputs))
                self.assertEqual(segments[-1]['end'], round(len(audio) / 16000, 3))
                self.assertEqual(segments[-1]['words'][0]['end'], segments[-1]['end'])

    def test_reordered_results_keep_speech_and_timestamp_on_own_chunk(self):
        out = self.run_batch([[
            {'uttid': 'seg_3', 'text': 'last', 'timestamp': [['last', 0.1, 0.7]]},
            {'uttid': 'seg_1', 'text': 'first'},
            {'uttid': 'seg_2', 'text': '', 'rtf': '0.1'},  # valid silence
        ]])
        self.assertEqual([(s['start'], s['text']) for s in out['segments']], [(0, 'first'), (2, 'last')])
        self.assertEqual(out['segments'][1]['words'][0]['start'], 2.1)

    def test_decoded_silence_is_not_a_failed_batch(self):
        rows = [{'uttid': f'seg_{i}', 'text': '', 'rtf': '0.1'} for i in range(1, 4)]
        self.assertEqual(self.run_batch([rows])['segments'], [])

    def test_invalid_batch_emits_no_segment(self):
        a, b, c = [{'uttid': 'seg_' + str(i), 'text': str(i)} for i in range(1, 4)]
        for batch in ([], [a, c], [a, a, c], [a, b, c, c], [a, b, None],
                      [a, b, {'uttid': 'other', 'text': 'X'}], [a, b, {'uttid': 'seg_3'}],
                      [a, b, {'uttid': 'seg_3', 'text': ''}], [a, b, {'uttid': [], 'text': 'X'}],
                      [{'uttid': row['uttid'], 'text': ''} for row in (a, b, c)]):
            with self.subTest(batch=batch):
                with self.assertRaises(firered.EngineError) as err:
                    self.run_batch([batch])
                self.assertEqual(err.exception.engine_error_code, 'inference_failed')
                self.assertFalse(any(k == 'segment' for k, _ in self.events))

    def test_empty_middle_batch_does_not_return_partial_transcript(self):
        with self.assertRaises(firered.EngineError):
            self.run_batch([[{'uttid': 'seg_1', 'text': 'A'}], [], [{'uttid': 'seg_3', 'text': 'C'}]], 1)


if __name__ == '__main__':
    unittest.main()
