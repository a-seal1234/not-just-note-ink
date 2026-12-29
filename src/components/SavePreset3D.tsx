import React, { useState } from 'react';
import { Save } from 'lucide-react';
import { addPreset3D } from '../services/preset3DLibrary';
import { scene3DBridge, uiStoreActions, use3DStore } from '../stores';
import { presetChoices, type Preset3DChoice } from '../utils/presets3D';
import { useI18n } from '../i18n';

const choiceId = (c: Preset3DChoice) => (c.side ? `${c.kind}-${c.side}` : c.kind);

/** Saves the selected model's pose, hand, body, face, or all of it to the 3D Materials panel. */
export const SavePreset3D: React.FC = () => {
  const { t } = useI18n();
  const mannequin = use3DStore((s) => s.mannequin);
  const hands = use3DStore((s) => s.mannequinHands);
  const hasFace = use3DStore((s) => s.mannequinHasFace);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState('');
  const [saving, setSaving] = useState(false);

  const choices = presetChoices({ isBuiltin: Boolean(mannequin), hands, hasFace });
  const choice = choices.find((c) => choiceId(c) === picked) ?? choices[0];
  const label = (c: Preset3DChoice): string => {
    switch (c.kind) {
      case 'pose':
        return t('Pose');
      case 'hand':
        if (hands.length === 1) return t('Hand Pose');
        return c.side === 'left' ? t('Left Hand') : t('Right Hand');
      case 'shape':
        return t('Body Shape');
      case 'face':
        return t('Face');
      case 'expression':
        return t('Expression');
      case 'model':
        return t('Whole Model');
    }
  };

  const save = async () => {
    const captured = scene3DBridge.capturePreset?.(choice);
    if (!captured || saving) return;
    setSaving(true);
    try {
      await addPreset3D(name.trim() || label(choice), captured.data, captured.thumbnail);
      uiStoreActions.showToast(t('Saved to My Presets in 3D Materials.'));
      setName('');
      setOpen(false);
    } catch (err) {
      console.error('[3D] Could not save the preset:', err);
      uiStoreActions.showToast(t('Could not save the preset.'));
    } finally {
      setSaving(false);
    }
  };

  const button = 'py-1 px-1.5 rounded-ui-xs border text-[10px] transition-colors cursor-pointer truncate disabled:opacity-40';
  const idle = 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover';
  const active = 'bg-ui-accent text-ui-accent-contrast border-transparent font-medium';

  return (
    <div className="space-y-1">
      <button
        type="button"
        data-testid="preset-3d-open"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`${button} ${idle} w-full flex items-center justify-center gap-1`}
      >
        <Save className="w-3 h-3 shrink-0" />
        {t('Save as Preset...')}
      </button>
      {open && (
        <form
          className="space-y-1 p-1.5 rounded-ui-sm border border-ui-subtle"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="grid grid-cols-2 gap-1">
            {choices.map((c) => (
              <button
                key={choiceId(c)}
                type="button"
                data-testid={`preset-3d-kind-${choiceId(c)}`}
                onClick={() => setPicked(choiceId(c))}
                className={`${button} ${c === choice ? active : idle}`}
              >
                {label(c)}
              </button>
            ))}
          </div>
          <div className="flex gap-1">
            <input
              type="text"
              value={name}
              maxLength={60}
              autoFocus
              placeholder={t('Name')}
              data-testid="preset-3d-name"
              onChange={(e) => setName(e.target.value)}
              className="flex-1 min-w-0 px-1.5 py-1 rounded-ui-xs border border-ui-subtle bg-ui-input text-[10px] text-ui-primary"
            />
            <button type="submit" disabled={saving} data-testid="preset-3d-save" className={`${button} ${active}`}>
              {t('Save')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
