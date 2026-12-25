import React, { useEffect, useState } from 'react';
import { Hand, Menu, MessageSquare, Move } from 'lucide-react';
import { ModalSheet } from '../components/ApplePrimitives';
import { guideSteps, type GuideStep } from './shared';

const STEP_ICONS: Record<GuideStep['icon'], typeof Hand> = {
  hand: Hand,
  move: Move,
  chat: MessageSquare,
  menu: Menu,
};
/* ------------------ 4. 初次见面引导弹层 ------------------ */

interface OnboardingSheetProps {
  open: boolean;
  onClose: () => void;
  onOpenCloudSettings: () => void;
  /** 设置里真正生效的快捷键，引导里照着写 */
  shortcuts?: Record<string, string | null | undefined>;
  /** 模型已经连好了：最后一步就不再催用户去填 API Key */
  cloudReady?: boolean;
}

export const OnboardingSheet: React.FC<OnboardingSheetProps> = ({
  open,
  onClose,
  onOpenCloudSettings,
  shortcuts,
  cloudReady = false,
}) => {
  const [step, setStep] = useState(0);
  const GUIDE_STEPS = guideSteps(shortcuts, cloudReady);

  // 关上时回到第一步（下次打开从头看）。以前是打开时才归零：那个副作用比第一次点击晚到时，
  // 刚点的「下一步」会被它冲回第 1 步
  useEffect(() => {
    if (!open) setStep(0);
  }, [open]);

  const current = GUIDE_STEPS[step];
  const isLast = step === GUIDE_STEPS.length - 1;
  const StepIcon = STEP_ICONS[current.icon];

  return (
    <ModalSheet open={open} onClose={onClose} panelName="onboarding" title="入门引导">
      <div className="xchat-guide flex flex-col gap-3.5 py-1">
        <div className="flex items-center justify-between">
          <span
            data-field="step"
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-medium"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
          >
            <StepIcon className="h-3 w-3" aria-hidden="true" />
            <span>{`${step + 1} / ${GUIDE_STEPS.length}`}</span>
          </span>
          <div className="flex gap-1.5" aria-hidden="true">
            {GUIDE_STEPS.map((_, idx) => (
              <span
                key={idx}
                className="apple-dot h-1.5 rounded-full transition-all duration-150"
                style={{
                  width: idx === step ? '18px' : '6px',
                  background: idx === step ? 'var(--accent)' : 'var(--border-strong)',
                }}
              />
            ))}
          </div>
        </div>

        {/* 点“下一步”时焦点留在按钮上，换页内容要主动念给读屏听 */}
        <div data-field="guide-body" aria-live="polite" className="flex flex-col gap-3.5">
          <h3 data-field="guide-title" className="text-[16px] font-semibold tracking-[-0.01em]">
            {current.title}
          </h3>
          <p data-field="guide-text" className="text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {current.text}
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 pt-2">
          {isLast ? (
            !cloudReady && (
              <button
                type="button"
                data-field="open-model"
                onClick={onOpenCloudSettings}
                className="apple-btn-secondary rounded-[8px] px-3.5 py-2 text-[13px] font-medium"
              >
                去填 API Key
              </button>
            )
          ) : (
            <button
              type="button"
              data-field="skip"
              onClick={onClose}
              className="apple-btn-secondary rounded-[8px] px-3.5 py-2 text-[13px] font-medium"
            >
              跳过
            </button>
          )}
          <button
            type="button"
            data-field="next"
            onClick={() => {
              if (!isLast) setStep((s) => s + 1);
              else onClose();
            }}
            className="apple-btn-primary rounded-[8px] px-4 py-2 text-[13px] font-medium"
          >
            {isLast ? '开始使用' : '下一步'}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
};
