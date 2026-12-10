import React from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Check, Info, Star } from 'lucide-react';
import {
  formatHardwareBasisText,
  recommendLocalCliModel,
  type HardwareProfile,
} from 'lib/hardwareRecommendation';

interface LocalCliPanelProps {
  whisperCommand: string;
  onCommandChange: (value: string) => void;
  onSave: () => void;
  enabled: boolean;
  onToggleEnabled: (value: boolean) => void;
  hardwareProfile?: HardwareProfile;
  hardwareLoaded?: boolean;
}

const LocalCliPanel: React.FC<LocalCliPanelProps> = ({
  whisperCommand,
  onCommandChange,
  onSave,
  enabled,
  onToggleEnabled,
  hardwareProfile,
  hardwareLoaded = false,
}) => {
  const { t } = useTranslation('resources');
  const { t: modelsT } = useTranslation('modelsControl');
  const recModel = hardwareProfile
    ? recommendLocalCliModel(hardwareProfile)
    : null;
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {t('engines.localCli.desc')}
      </p>

      {hardwareProfile && hardwareLoaded && recModel && (
        <div className="flex items-start gap-2.5 rounded-lg border border-primary/30 bg-primary/5 p-3">
          <Star className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div className="min-w-0">
            <p className="text-xs font-medium">
              {t('engines.hardwareRec.localCliTitle', { model: recModel })}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {formatHardwareBasisText(hardwareProfile, modelsT)}
            </p>
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-3 rounded-lg bg-card p-3">
        <div className="min-w-0">
          <Label htmlFor="localcli-enable" className="text-sm font-medium">
            {t('engines.localCli.enable')}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t('engines.localCli.enableHint')}
          </p>
        </div>
        <Switch
          id="localcli-enable"
          checked={enabled}
          onCheckedChange={onToggleEnabled}
        />
      </div>

      <div className="space-y-1.5 rounded-lg bg-card p-3">
        <div className="flex items-center gap-1.5">
          <label htmlFor="localcli-command" className="text-sm font-medium">
            {t('engines.localCli.commandLabel')}
          </label>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={t('engines.localCli.commandLabel')}
                className="text-muted-foreground hover:text-foreground"
              >
                <Info className="h-3.5 w-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-[260px] whitespace-pre-line text-xs leading-relaxed">
              {t('engines.localCli.commandTooltip')}
            </TooltipContent>
          </Tooltip>
        </div>
        <Textarea
          id="localcli-command"
          value={whisperCommand}
          onChange={(e) => onCommandChange(e.target.value)}
          placeholder={t('engines.localCli.commandPlaceholder')}
          rows={4}
          className="font-mono text-sm"
        />
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {t('engines.localCli.commandHint')}
          </p>
          <Button size="sm" className="shrink-0 gap-1.5" onClick={onSave}>
            <Check className="h-3.5 w-3.5" />
            {t('engines.localCli.save')}
          </Button>
        </div>
      </div>
    </div>
  );
};

export default LocalCliPanel;
