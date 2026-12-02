import type { UserFaceAnalysisResult } from './userFaceAnalysis.ts';
import './videoAnalysis.css';

const speechLabels = {
  unknown: '无法判断',
  'no-speech-motion': '未检测到说话动作',
  'possible-speech': '疑似说话',
  'normal-speech': '检测到持续说话口型',
} satisfies Record<UserFaceAnalysisResult['speech'], string>;

const expressionLabels = {
  angry: '生气',
  disgust: '厌恶',
  fear: '害怕',
  frown: '嘴角下压',
  happy: '高兴',
  neutral: '中性',
  sad: '悲伤',
  surprise: '惊讶',
} satisfies Record<NonNullable<UserFaceAnalysisResult['expression']>['label'], string>;

export function UserFaceStatus({ result, className }: {
  result: UserFaceAnalysisResult | null;
  className?: string;
}) {
  const expression = result?.expression;
  const expressionLabel = expression?.confidence === null && expression.label === 'happy' ? '微笑'
    : expression?.confidence === null && expression.label === 'neutral' ? '未见明显表情'
      : expression && expressionLabels[expression.label];

  return (
    <dl className={className ? `user-face-status ${className}` : 'user-face-status'} aria-label="用户视频检测结果">
      <div>
        <dt>人脸在场</dt>
        <dd>{result ? (result.facePresent ? '在画面内' : '未检测到人脸') : '等待检测'}</dd>
      </div>
      <div>
        <dt>说话状态</dt>
        <dd>{result ? speechLabels[result.speech] : '等待检测'}</dd>
      </div>
      <div>
        <dt>用户表情</dt>
        <dd>
          {expressionLabel ?? (result ? '无法判断' : '等待检测')}
          {typeof expression?.confidence === 'number' && ` · ${Math.round(expression.confidence * 100)}%`}
        </dd>
      </div>
    </dl>
  );
}
