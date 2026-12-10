import React, { useEffect, useState } from 'react';
import { useWatch } from 'react-hook-form';
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Badge } from '@/components/ui/badge';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import {
  QWEN_GPU_ADVANCED_PARAM_SPECS,
  isValidQwenGpuAdvancedParamValue,
  type QwenGpuAdvancedParamSpec,
  type QwenGpuAdvancedSettingKey,
} from '../../../../types/transcriptionParams';
import { getGpuModelSpec } from '../../../../types/qwenGpuModels';

function formatDraft(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : '';
}

const QwenGpuAdvancedNumberField: React.FC<{
  form: any;
  spec: QwenGpuAdvancedParamSpec;
  field: any;
}> = ({ form, spec, field }) => {
  const { t } = useTranslation('tasks');
  // 直接监听表单值（不传 defaultValue），避免 RHF useController 在被设为 undefined 时回退到挂载初值
  const watchedValue = useWatch({
    control: form.control,
    name: spec.settingKey,
  });
  const [draft, setDraft] = useState(() => formatDraft(watchedValue));
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!editing) {
      setDraft(formatDraft(watchedValue));
    }
  }, [editing, watchedValue]);

  const validationMessage = t(
    spec.integer
      ? 'qwenGpuAdvanced.integerRangeError'
      : 'qwenGpuAdvanced.rangeError',
    { min: spec.min, max: spec.max },
  );

  const updateFormValue = (raw: string) => {
    if (raw.trim() === '') {
      form.setValue(spec.settingKey, undefined, {
        shouldDirty: true,
        shouldValidate: true,
      });
      form.clearErrors(spec.settingKey);
      return;
    }

    const nextValue = Number(raw);
    if (isValidQwenGpuAdvancedParamValue(nextValue, spec)) {
      form.setValue(spec.settingKey, nextValue, {
        shouldDirty: true,
        shouldValidate: true,
      });
      form.clearErrors(spec.settingKey);
      return;
    }

    form.setValue(spec.settingKey, undefined, {
      shouldDirty: true,
      shouldValidate: false,
    });
    form.setError(spec.settingKey, {
      type: 'validate',
      message: validationMessage,
    });
  };

  return (
    <FormItem>
      <FormLabel>
        {t(`qwenGpuAdvanced.fields.${spec.runtimeKey}.label`)}
      </FormLabel>
      <FormControl>
        <Input
          type="text"
          inputMode={spec.integer ? 'numeric' : 'decimal'}
          value={draft}
          placeholder={t(
            `qwenGpuAdvanced.fields.${spec.runtimeKey}.placeholder`,
          )}
          onFocus={() => setEditing(true)}
          onChange={(event) => {
            const raw = event.target.value;
            setDraft(raw);
            updateFormValue(raw);
          }}
          onBlur={() => {
            const parsed = draft.trim() === '' ? undefined : Number(draft);
            if (
              parsed === undefined ||
              !isValidQwenGpuAdvancedParamValue(parsed, spec)
            ) {
              setDraft('');
              form.setValue(spec.settingKey, undefined, {
                shouldDirty: true,
                shouldValidate: true,
              });
              form.clearErrors(spec.settingKey);
            } else {
              setDraft(String(parsed));
              form.setValue(spec.settingKey, parsed, {
                shouldDirty: true,
                shouldValidate: true,
              });
              form.clearErrors(spec.settingKey);
            }
            setEditing(false);
            field.onBlur();
          }}
        />
      </FormControl>
      <FormDescription className="text-xs">
        {t(`qwenGpuAdvanced.fields.${spec.runtimeKey}.hint`)}
      </FormDescription>
      <FormMessage />
    </FormItem>
  );
};

const QwenGpuAdvancedFields: React.FC<{ form: any; model?: string }> = ({
  form,
  model,
}) => {
  const { t } = useTranslation('tasks');
  const modelSpec = getGpuModelSpec(model);
  const visibleSpecs = modelSpec.supportsLlmDecoding
    ? QWEN_GPU_ADVANCED_PARAM_SPECS
    : QWEN_GPU_ADVANCED_PARAM_SPECS.filter(
        (spec) => spec.runtimeKey === 'batch_size',
      );
  const badgeText =
    modelSpec.arch === 'canary-qwen'
      ? 'Canary-Qwen'
      : modelSpec.arch === 'firered2-aed'
        ? 'FireRedASR2-AED'
        : modelSpec.arch === 'firered2-llm'
          ? 'FireRedASR2-LLM'
          : modelSpec.arch === 'omniasr-ctc'
            ? 'OmniASR-CTC'
            : modelSpec.arch === 'omniasr-llm'
              ? 'OmniASR-LLM'
              : 'Qwen3-ASR GPU';
  const descriptionKey =
    modelSpec.arch === 'canary-qwen'
      ? 'qwenGpuAdvanced.canaryDescription'
      : modelSpec.arch === 'firered2-aed'
        ? 'qwenGpuAdvanced.fireredAedDescription'
        : modelSpec.arch === 'firered2-llm'
          ? 'qwenGpuAdvanced.fireredLlmDescription'
          : modelSpec.arch === 'omniasr-ctc'
            ? 'qwenGpuAdvanced.omniCtcDescription'
            : modelSpec.arch === 'omniasr-llm'
              ? 'qwenGpuAdvanced.omniLlmDescription'
              : 'qwenGpuAdvanced.description';

  return (
    <Collapsible className="rounded-lg border">
      <CollapsibleTrigger
        type="button"
        className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
      >
        <span className="space-y-0.5">
          <span className="flex items-center gap-2 text-sm font-medium">
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {t('qwenGpuAdvanced.title')}
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
              {badgeText}
            </Badge>
          </span>
          <span className="block text-xs font-normal text-muted-foreground">
            {t('qwenGpuAdvanced.summary')}
          </span>
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-4 border-t px-3 py-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t(descriptionKey)}
        </p>

        {modelSpec.supportsForcedAligner && (
          <FormField
            control={form.control}
            name="qwenGpuUseForcedAligner"
            render={({ field }) => {
              const checked = field.value !== false;
              return (
                <FormItem className="space-y-2 rounded-lg border p-2.5">
                  <div className="flex flex-row items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <FormLabel className="text-sm font-medium">
                        {t('qwenGpuAdvanced.fields.use_forced_aligner.label')}
                      </FormLabel>
                      <p className="text-xs text-muted-foreground">
                        {t('qwenGpuAdvanced.fields.use_forced_aligner.hint')}
                      </p>
                    </div>
                    <FormControl>
                      <Switch
                        checked={checked}
                        onCheckedChange={field.onChange}
                      />
                    </FormControl>
                  </div>
                </FormItem>
              );
            }}
          />
        )}

        {modelSpec.supportsContextBias && (
          <>
            <FormField
              control={form.control}
              name="qwenGpuUseGlossary"
              render={({ field }) => {
                const checked = field.value !== false;
                return (
                  <FormItem className="space-y-2 rounded-lg border p-2.5">
                    <div className="flex flex-row items-center justify-between gap-2">
                      <div className="space-y-0.5">
                        <FormLabel className="text-sm font-medium">
                          {t('qwenGpuAdvanced.fields.use_glossary.label')}
                        </FormLabel>
                        <p className="text-xs text-muted-foreground">
                          {t('qwenGpuAdvanced.fields.use_glossary.hint')}
                        </p>
                      </div>
                      <FormControl>
                        <Switch
                          checked={checked}
                          onCheckedChange={field.onChange}
                        />
                      </FormControl>
                    </div>
                  </FormItem>
                );
              }}
            />

            <FormField
              control={form.control}
              name="qwenGpuContext"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    {t('qwenGpuAdvanced.fields.context.label')}
                  </FormLabel>
                  <FormControl>
                    <Textarea
                      className="min-h-[68px] text-xs"
                      placeholder={t(
                        'qwenGpuAdvanced.fields.context.placeholder',
                      )}
                      value={field.value || ''}
                      onChange={field.onChange}
                    />
                  </FormControl>
                  <FormDescription className="text-xs">
                    {t('qwenGpuAdvanced.fields.context.hint')}
                  </FormDescription>
                </FormItem>
              )}
            />
          </>
        )}

        {visibleSpecs.map((spec) => (
          <FormField
            key={spec.settingKey}
            control={form.control}
            name={spec.settingKey}
            rules={{
              validate: (value) =>
                value === undefined ||
                value === '' ||
                isValidQwenGpuAdvancedParamValue(value, spec) ||
                t(
                  spec.integer
                    ? 'qwenGpuAdvanced.integerRangeError'
                    : 'qwenGpuAdvanced.rangeError',
                  { min: spec.min, max: spec.max },
                ),
            }}
            render={({ field }) => (
              <QwenGpuAdvancedNumberField
                form={form}
                spec={spec}
                field={field}
              />
            )}
          />
        ))}

        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          onClick={() => {
            visibleSpecs.forEach((spec) => {
              form.setValue(
                spec.settingKey as QwenGpuAdvancedSettingKey,
                undefined,
                { shouldDirty: true, shouldValidate: true },
              );
              form.clearErrors(spec.settingKey);
            });
            if (modelSpec.supportsForcedAligner) {
              form.setValue('qwenGpuUseForcedAligner', true, {
                shouldDirty: true,
                shouldValidate: true,
              });
            }
            if (modelSpec.supportsContextBias) {
              form.setValue('qwenGpuUseGlossary', true, {
                shouldDirty: true,
                shouldValidate: true,
              });
              form.setValue('qwenGpuContext', '', {
                shouldDirty: true,
                shouldValidate: true,
              });
            }
          }}
        >
          {t('qwenGpuAdvanced.reset')}
        </button>
      </CollapsibleContent>
    </Collapsible>
  );
};

export default QwenGpuAdvancedFields;
