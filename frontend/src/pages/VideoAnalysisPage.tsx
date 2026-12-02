import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ModelResultLog, type ModelResultSample } from '../modules/media/modelResultLog.ts';
import { startUserFaceAnalysis, type UserFaceAnalysisResult } from '../modules/media/userFaceAnalysis.ts';
import { UserFaceStatus } from '../modules/media/UserFaceStatus.tsx';

const phaseText = {
  idle: '摄像头已关闭',
  requesting: '等待摄像头授权',
  loading: '正在加载人脸检测模型',
  running: '正在分析视频',
};

function getCameraError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return '请在浏览器中允许访问摄像头后重试。';
    if (error.name === 'NotFoundError') return '未找到可用摄像头。';
    if (error.name === 'NotReadableError') return '无法读取摄像头，请检查摄像头是否被其他应用占用。';
  }
  return '无法启动摄像头，请检查设备连接后重试。';
}

export function VideoAnalysisPage({ showBackLink = true, allowReplay = false, allowModelLog = false }: {
  showBackLink?: boolean;
  allowReplay?: boolean;
  allowModelLog?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const releaseSessionRef = useRef<(() => void) | null>(null);
  const [phase, setPhase] = useState<keyof typeof phaseText>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  const [result, setResult] = useState<UserFaceAnalysisResult | null>(null);
  const [playingFile, setPlayingFile] = useState(false);
  const modelLogRef = useRef<{ log: ModelResultLog; active: boolean } | null>(null);
  const [logging, setLogging] = useState(false);
  const [loggedFrames, setLoggedFrames] = useState(0);
  const [lastLoggedTime, setLastLoggedTime] = useState<number | null>(null);
  const [logMarker, setLogMarker] = useState<{ index: number; videoTimeMs: number } | null>(null);
  const [logMessage, setLogMessage] = useState('');

  useEffect(() => () => releaseSessionRef.current?.(), []);

  function startModelLog() {
    modelLogRef.current = { log: new ModelResultLog(playingFile ? 'file' : 'camera'), active: true };
    setLogging(true);
    setLoggedFrames(0);
    setLastLoggedTime(null);
    setLogMarker(null);
    setLogMessage('');
  }

  function stopModelLog() {
    const capture = modelLogRef.current;
    if (!capture?.active) return;
    capture.active = false;
    setLogging(false);
  }

  function stopAtLogLimit() {
    stopModelLog();
    setLogMessage('日志已达容量上限，可下载已采集的数据。');
  }

  function recordModelResult(sample: ModelResultSample) {
    const capture = modelLogRef.current;
    if (!capture?.active) return;
    try {
      if (capture.log.addSample(sample)) {
        setLoggedFrames(capture.log.frameCount);
        setLastLoggedTime(sample.videoTimeMs);
      } else if (capture.log.limitReached) {
        stopAtLogLimit();
      }
    } catch {
      stopModelLog();
      setLogMessage('日志写入失败，可下载此前采集的数据。');
    }
  }

  function markLog() {
    const capture = modelLogRef.current;
    const video = videoRef.current;
    if (!capture?.active || !video) return;
    const videoTimeMs = video.currentTime * 1000;
    if (capture.log.addMarker(videoTimeMs)) {
      setLogMarker({ index: capture.log.markerCount, videoTimeMs });
    } else {
      stopAtLogLimit();
    }
  }

  function stopCamera() {
    releaseSessionRef.current?.();
    stopModelLog();
    setPhase('idle');
    setResult(null);
    setPlayingFile(false);
  }

  async function startVideo(file?: File) {
    const video = videoRef.current;
    if (!video || releaseSessionRef.current) return;

    setErrorMessage('');
    setResult(null);

    if (!file && !navigator.mediaDevices?.getUserMedia) {
      setErrorMessage('当前环境无法访问摄像头，请使用 HTTPS 或 localhost 打开页面。');
      return;
    }

    const controller = new AbortController();
    let stream: MediaStream | undefined;
    let objectUrl: string | undefined;
    let stopAnalysis: (() => void) | undefined;

    function releaseSession() {
      controller.abort();
      stopAnalysis?.();
      stream?.getTracks().forEach((track) => track.stop());
      if (video && video.srcObject === stream) video.srcObject = null;
      if (objectUrl) {
        video?.removeAttribute('src');
        video?.load();
        URL.revokeObjectURL(objectUrl);
      }
      if (releaseSessionRef.current === releaseSession) releaseSessionRef.current = null;
    }

    function fail(message: string) {
      if (controller.signal.aborted) return;
      releaseSession();
      stopModelLog();
      setPhase('idle');
      setResult(null);
      setPlayingFile(false);
      setErrorMessage(message);
    }

    releaseSessionRef.current = releaseSession;
    setPhase(file ? 'loading' : 'requesting');

    try {
      if (file) {
        objectUrl = URL.createObjectURL(file);
        setPlayingFile(true);
        video.src = objectUrl;
        video.addEventListener('error', () => fail('无法读取视频，请选择浏览器支持的视频文件。'), {
          once: true, signal: controller.signal,
        });
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: 'user',
            width: { ideal: 640 },
            height: { ideal: 480 },
          },
        });
        if (controller.signal.aborted) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        for (const track of stream.getVideoTracks()) {
          track.addEventListener('ended', () => fail('摄像头已断开，请重新开启。'), {
            once: true, signal: controller.signal,
          });
        }
        video.srcObject = stream;
      }
      await video.play();
    } catch (error) {
      fail(file ? '无法播放该视频，请选择浏览器支持的视频文件。' : getCameraError(error));
      return;
    }

    if (controller.signal.aborted) return;
    setPhase('loading');

    try {
      stopAnalysis = startUserFaceAnalysis(video, {
        onModelResult: allowModelLog ? recordModelResult : undefined,
        onResult(nextResult) {
          if (controller.signal.aborted) return;
          setPhase('running');
          setResult(nextResult);
        },
        onError() {
          fail('视频检测失败，请重新打开视频源。');
        },
      });
      if (controller.signal.aborted) stopAnalysis();
    } catch {
      fail('视频检测启动失败，请重新开启摄像头重试。');
    }
  }

  const cameraActive = phase !== 'idle';
  const showVideo = phase === 'loading' || phase === 'running';

  return (
    <main className="video-analysis-page">
      {showBackLink && <Link className="video-analysis-back" to="/welcome">返回首页</Link>}
      <h1>实时视频检测</h1>

      <div className="video-analysis-controls">
        <button
          type="button"
          onClick={cameraActive ? stopCamera : () => void startVideo()}
        >
          {phase === 'requesting' ? '取消' : playingFile ? '关闭视频' : cameraActive ? '关闭摄像头' : '开启摄像头'}
        </button>
        {allowReplay && (
          <label>
            本地视频
            <input type="file" accept="video/*" disabled={cameraActive} onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void startVideo(file);
            }} />
          </label>
        )}
        <span role="status">{phaseText[phase]}</span>
      </div>

      {allowModelLog && (
        <section aria-label="模型原始日志">
          <div className="video-analysis-controls">
            <button type="button" disabled={!showVideo} onClick={logging ? stopModelLog : startModelLog}>
              {logging ? '停止采集日志' : loggedFrames || logMarker ? '开始新采集' : '开始采集日志'}
            </button>
            <button type="button" disabled={!logging} onClick={markLog}>添加同步标记</button>
            <button
              type="button"
              disabled={logging || (!loggedFrames && !logMarker)}
              onClick={() => modelLogRef.current?.log.download()}
            >
              下载原始日志（JSONL）
            </button>
          </div>
          <p className="video-analysis-log-status">
            {logging ? '采集中' : '已停止'} · {loggedFrames} 条推理
            {lastLoggedTime !== null && ` · 视频 ${(lastLoggedTime / 1000).toFixed(3)} s`}
            {logMarker && ` · 标记 ${logMarker.index}（${(logMarker.videoTimeMs / 1000).toFixed(3)} s）`}
          </p>
          {logMessage && <p role="status">{logMessage}</p>}
        </section>
      )}

      {errorMessage && <p className="video-analysis-error" role="alert">{errorMessage}</p>}

      <div className="video-analysis-preview" data-active={showVideo}>
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          controls={playingFile}
          onSeeking={() => setResult(null)}
          aria-label={playingFile ? '本地视频画面' : '摄像头画面'}
        />
      </div>

      <UserFaceStatus result={result} />
    </main>
  );
}
