import React, { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { ModalSheet } from '../components/ApplePrimitives';
import { GUIDE_STEPS } from './shared';
/* ------------------ 4. 初次见面引导弹层 ------------------ */

interface OnboardingSheetProps {
  open: boolean;
  onClose: () => void;
  onOpenCloudSettings: () => void;
}

export const OnboardingSheet: React.FC<OnboardingSheetProps> = ({
  open,
  onClose,
  onOpenCloudSettings,
}) => {
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (open) setStep(0);
  }, [open]);

  const current = GUIDE_STEPS[step];
  const isLast = step === GUIDE_STEPS.length - 1;

  return (
    <ModalSheet open={open} onClose={onClose} panelName="onboarding" title="初次见面">
      <div className="xchat-guide flex flex-col gap-3.5 py-1">
        <div className="flex items-center justify-between">
          <span
            data-field="step"
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <Sparkles className="h-3 w-3" />
            <span>{`${step + 1} / ${GUIDE_STEPS.length}`}</span>
          </span>
          <div className="flex gap-1.5">
            {GUIDE_STEPS.map((_, idx) => (
              <span
                key={idx}
                className="h-1.5 rounded-full transition-all duration-150"
                style={{
                  width: idx === step ? '18px' : '6px',
                  background: idx === step ? 'var(--accent)' : 'var(--border-strong)',
                }}
              />
            ))}
          </div>
        </div>

        <h3 data-field="guide-title" className="text-[16px] font-semibold tracking-[-0.01em]">
          {current.title}
        </h3>
        <p data-field="guide-text" className="text-[13.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {current.text}
        </p>

        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            data-field="skip"
            onClick={onClose}
            className="apple-btn-secondary rounded-[10px] px-3.5 py-2 text-[13px] font-medium"
          >
            {isLast ? '稍后设置' : '跳过'}
          </button>
          <button
            type="button"
            data-field="next"
            onClick={() => {
              if (!isLast) {
                setStep((s) => s + 1);
              } else {
                onOpenCloudSettings();
              }
            }}
            className="apple-btn-primary rounded-[10px] px-4 py-2 text-[13px] font-medium"
          >
            {isLast ? '打开模型设置' : '下一步'}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
};
