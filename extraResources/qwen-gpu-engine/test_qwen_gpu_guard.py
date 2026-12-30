import types
import unittest

import qwen_gpu_engine as eng


F1_CONTEXT = (
    "Max Verstappen, Verstappen, Max, VER, Liam Lawson, Lawson, Liam, LAW, "
    "Lewis Hamilton, Hamilton, Lewis, HAM, Charles Leclerc, Leclerc, Charles, LEC, "
    "Lando Norris, Norris, Lando, NOR, Oscar Piastri, Piastri, Oscar, PIA, "
    "George Russell, Russell, George, RUS, Andrea Kimi Antonelli, Fernando Alonso, "
    "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, Carlos Sainz, "
    "Nico Hulkenberg, Gabriel Bortoleto, Yuki Tsunoda, Isack Hadjar, Esteban Ocon"
)


class QwenGpuGuardTests(unittest.TestCase):
    def setUp(self):
        self.matchers = eng._compile_context_matchers(F1_CONTEXT)

    def test_detects_context_echo_and_burst_rate(self):
        hallucinated = (
            "Liam Lawson, Lewis Hamilton, Charles Leclerc, Lando Norris, "
            "Oscar Piastri, George Russell, Andrea Kimi Antonelli, Fernando Alonso, "
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, Carlos Sainz, "
            "Nico Hulkenberg, Gabriel Bortoleto, Yuki Tsunoda, Isack Hadjar, Esteban Ocon."
        )
        reason = eng._detect_context_hallucination(hallucinated, self.matchers, 10.0)
        self.assertIn(reason, ("context_echo", "burst_rate"))

    def test_detects_smaller_sequential_context_echo(self):
        seq_echo = (
            "Lando Norris, Oscar Piastri, George Russell, "
            "Andrea Kimi Antonelli, Fernando Alonso, Lance Stroll"
        )
        self.assertEqual(
            eng._detect_context_hallucination(seq_echo, self.matchers, 10.0),
            "context_echo",
        )

    def test_detects_repeat_loop(self):
        loop_text = (
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, "
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, "
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, "
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon"
        )
        self.assertEqual(
            eng._detect_context_hallucination(loop_text, self.matchers, 10.0),
            "repeat_loop",
        )

    def test_allows_normal_podcast_mentioning_several_drivers(self):
        normal_text = (
            "Liam Lawson, Lewis Hamilton, Charles Leclerc, and Damon will play the guitar. "
            "Yeah, I've heard him play the guitar. Mate, that is a band right there."
        )
        self.assertIsNone(
            eng._detect_context_hallucination(normal_text, self.matchers, 10.0)
        )

    def test_clamps_out_of_bounds_forced_aligner_word_timestamps(self):
        items = [
            types.SimpleNamespace(text="Hello", start_time=0.2, end_time=0.8),
            types.SimpleNamespace(text="Latifi", start_time=43.2, end_time=43.8),
            types.SimpleNamespace(text="Nyck", start_time=43.9, end_time=44.1),
        ]
        words = eng._format_aligned_words(items, offset_sec=235.296, seg_start=235.296, seg_end=245.312)
        self.assertEqual(len(words), 3)
        for w in words:
            self.assertGreaterEqual(w["start"], 235.296)
            self.assertLessEqual(w["start"], w["end"])
            self.assertLessEqual(w["end"], 245.312)

    def test_guard_drops_hallucination_when_retry_returns_empty(self):
        hallucinated = (
            "Lando Norris, Oscar Piastri, George Russell, "
            "Andrea Kimi Antonelli, Fernando Alonso, Lance Stroll"
        )
        items = [(0.0, 10.0, None, 0.5)]
        results = [types.SimpleNamespace(text=hallucinated, language="English")]
        guarded = eng._apply_context_hallucination_guard(
            items=items,
            asr_results=results,
            ctx_matchers=self.matchers,
            retry_fn=lambda _payload: [types.SimpleNamespace(text="", language="English")],
            is_cancelled=lambda: False,
        )
        self.assertEqual(guarded[0].text, "")

    def test_guard_drops_hallucination_when_retry_still_loops(self):
        hallucinated = (
            "Lando Norris, Oscar Piastri, George Russell, "
            "Andrea Kimi Antonelli, Fernando Alonso, Lance Stroll"
        )
        loop_text = (
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, "
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, "
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon, "
            "Lance Stroll, Pierre Gasly, Jack Doohan, Alexander Albon"
        )
        items = [(0.0, 10.0, None, 0.5)]
        results = [types.SimpleNamespace(text=hallucinated, language="English")]
        guarded = eng._apply_context_hallucination_guard(
            items=items,
            asr_results=results,
            ctx_matchers=self.matchers,
            retry_fn=lambda _payload: [types.SimpleNamespace(text=loop_text, language="English")],
            is_cancelled=lambda: False,
        )
        self.assertEqual(guarded[0].text, "")

    def test_guard_accepts_clean_retry_result(self):
        hallucinated = (
            "Lando Norris, Oscar Piastri, George Russell, "
            "Andrea Kimi Antonelli, Fernando Alonso, Lance Stroll"
        )
        items = [(0.0, 10.0, None, 0.5)]
        results = [types.SimpleNamespace(text=hallucinated, language="English")]
        guarded = eng._apply_context_hallucination_guard(
            items=items,
            asr_results=results,
            ctx_matchers=self.matchers,
            retry_fn=lambda _payload: [
                types.SimpleNamespace(text="Damon Hill played the guitar.", language="English")
            ],
            is_cancelled=lambda: False,
        )
        self.assertEqual(guarded[0].text, "Damon Hill played the guitar.")


if __name__ == "__main__":
    unittest.main()
