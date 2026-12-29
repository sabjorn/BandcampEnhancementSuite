import { analyze } from 'web-audio-beat-detector';
import { isThemeActive, themeToken } from './theme';

import Logger from './logger';
import { requestConfig, toggleSetting, onConfigChanged } from './config';
import { mousedownCallback } from './utilities';

const metadataCache: Map<number, { waveform: number[]; bpm: number }> = new Map();

export async function toggleWaveformCanvas(log: Logger): Promise<void> {
  try {
    await toggleSetting('displayWaveform');
  } catch (error) {
    log.error(`Failed to toggle the waveform display: ${error}`);
  }
}

export function monitorAudioCanPlay(canvasDisplayToggle: HTMLInputElement, generateAudioFeatures: () => void): void {
  const audio = document.querySelector('audio') as HTMLAudioElement;
  if (audio && !audio.paused && canvasDisplayToggle.checked) {
    generateAudioFeatures();
  }
}

export function monitorAudioTimeupdate(
  e: Event,
  canvas: HTMLCanvasElement,
  waveformOverlayColour: string,
  waveformColour: string
): void {
  const audio = e.target as HTMLAudioElement;
  if (!audio || !audio.duration) return;

  const progress = audio.currentTime / audio.duration;
  drawOverlay(canvas, progress, waveformOverlayColour, waveformColour);
}

export function applyAudioConfig(
  config: { displayWaveform?: boolean },
  canvas: HTMLCanvasElement,
  canvasDisplayToggle: HTMLInputElement,
  _log: Logger
): void {
  if (typeof config?.displayWaveform !== 'boolean') return;

  canvas.style.display = config.displayWaveform ? 'inherit' : 'none';
  canvasDisplayToggle.checked = config.displayWaveform;
}

export function extractTrackId(audioSrc: string): number | null {
  const match = audioSrc.match(/stream\/[^/]+\/[^/]+\/(\d+)/);
  if (!match) return null;

  const trackId = parseInt(match[1], 10);
  return isNaN(trackId) ? null : trackId;
}

export async function fetchCachedMetadata(
  trackId: number,
  log: Logger
): Promise<{ waveform: number[]; bpm: number } | null> {
  const memoryCached = metadataCache.get(trackId);
  if (memoryCached) {
    return memoryCached;
  }

  const apiMetadata = await chrome.runtime
    .sendMessage({
      contentScriptQuery: 'fetchTrackMetadata',
      trackId: trackId
    })
    .catch((error: Error) => {
      log.warn(`Failed to fetch cached metadata: ${error.message}`);
      return null;
    });

  if (apiMetadata && apiMetadata.waveform && apiMetadata.bpm) {
    metadataCache.set(trackId, apiMetadata);
  }

  return apiMetadata;
}

export interface AudioFeatureOptions {
  onWaveformReady?: () => void;
  urlFormatter?: (audioSrc: string) => {
    url?: string;
    stream?: { type: 'direct-path' | 'full-url'; path?: string; url?: string };
  };
  trackId?: number | null;
}

export async function generateAudioFeatures(
  currentAudio: () => HTMLAudioElement | null,
  canvas: HTMLCanvasElement,
  onBpmUpdate: (bpm: number | null) => void,
  waveformColour: string,
  log: Logger,
  currentTarget: { value?: string },
  options: AudioFeatureOptions = {}
): Promise<void> {
  const datapoints = 100;
  const audio = currentAudio();
  if (!audio) return;
  if (currentTarget.value === audio.src) return;

  const src = audio.src;
  currentTarget.value = src;
  onBpmUpdate(null);
  canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height);

  const trackId = options.trackId ?? extractTrackId(audio.src);
  if (!trackId) {
    log.warn(`Track id unknown for ${audio.src}, metadata will be neither read from nor written to the cache`);
  }

  if (trackId) {
    const cachedMetadata = await fetchCachedMetadata(trackId, log);
    if (audio.src !== src) return;
    if (cachedMetadata?.waveform?.length && cachedMetadata.bpm) {
      onBpmUpdate(cachedMetadata.bpm);

      const max = cachedMetadata.waveform.reduce((a: number, b: number) => Math.max(a, b));
      for (let i = 0; i < cachedMetadata.waveform.length; i++) {
        const amplitude = cachedMetadata.waveform[i] / max;
        fillBar(canvas, amplitude, i, cachedMetadata.waveform.length, waveformColour);
      }
      options.onWaveformReady?.();
      return;
    }
  }

  const ctx = new AudioContext();

  const requestParams = options.urlFormatter
    ? options.urlFormatter(audio.src)
    : { url: audio.src.split('stream/')[1] };

  chrome.runtime.sendMessage(
    {
      contentScriptQuery: 'renderBuffer',
      ...requestParams
    },
    audioData => {
      const audioBuffer_ = new Uint8Array(audioData.data).buffer;
      const decodePromise = ctx.decodeAudioData(audioBuffer_);

      const bpmPromise = decodePromise.then(decodedAudio =>
        analyze(decodedAudio)
          .then(bpm => {
            if (audio.src === src) onBpmUpdate(bpm);
            return bpm;
          })
          .catch(err => {
            log.error(`error finding bpm for track: ${err}`);
            return null;
          })
      );

      const waveformPromise = decodePromise.then(decodedAudio => {
        if (audio.src !== src) return null;
        const leftChannel = decodedAudio.getChannelData(0);

        const stepSize = Math.round(decodedAudio.length / datapoints);

        const rmsSize = Math.min(stepSize, 128);
        const subStepSize = Math.round(stepSize / rmsSize);
        const rmsBuffer = [];
        for (let i = 0; i < datapoints; i++) {
          let rms = 0.0;
          for (let sample = 0; sample < rmsSize; sample++) {
            const sampleIndex = i * stepSize + sample * subStepSize;
            const audioSample = leftChannel[sampleIndex];
            rms += audioSample ** 2;
          }
          rmsBuffer.push(Math.sqrt(rms / rmsSize));
        }

        const max = rmsBuffer.reduce((a, b) => Math.max(a, b));
        for (let i = 0; i < rmsBuffer.length; i++) {
          const amplitude = rmsBuffer[i] / max;
          fillBar(canvas, amplitude, i, datapoints, waveformColour);
        }

        options.onWaveformReady?.();
        return rmsBuffer;
      });

      Promise.all([bpmPromise, waveformPromise]).then(([bpm, waveform]) => {
        if (trackId && bpm !== null && waveform !== null) {
          chrome.runtime
            .sendMessage({
              contentScriptQuery: 'postTrackMetadata',
              trackId: trackId,
              waveform: waveform,
              bpm: bpm
            })
            .catch((error: Error) => {
              log.warn(`Failed to cache track metadata: ${error.message}`);
            });
        }
      });
    }
  );
}

function resolveWaveformColours(): [string, string] {
  if (isThemeActive()) return [themeToken('waveform'), themeToken('waveformPlayed')];

  const bg: Element | null = document.querySelector('h2.trackTitle');
  if (!bg) return ['white', 'black'];

  const colour = window.getComputedStyle(bg, null).getPropertyValue('color');

  return [colour, invertColour(colour)];
}

export function initAudioFeatures(): void {
  const log = new Logger();

  const currentTarget = { value: undefined as string | undefined };

  const canvas = createCanvas();
  canvas.addEventListener('click', mousedownCallback);

  const canvasDisplayToggle = createCanvasDisplayToggle();
  const parentNode = canvasDisplayToggle.parentNode as HTMLElement;
  if (parentNode) {
    parentNode.addEventListener('click', () => void toggleWaveformCanvas(log));
  }

  const bpmDisplay = createBpmDisplay();

  const [waveformColour, waveformOverlayColour] = resolveWaveformColours();

  const audio = document.querySelector('audio');
  if (audio) {
    audio.addEventListener('canplay', () =>
      monitorAudioCanPlay(canvasDisplayToggle, () =>
        generateAudioFeatures(
          () => audio,
          canvas,
          bpm => {
            bpmDisplay.innerText = bpm !== null ? `bpm: ${bpm.toFixed(2)}` : '';
          },
          waveformColour,
          log,
          currentTarget
        )
      )
    );
    audio.addEventListener('timeupdate', (e: Event) =>
      monitorAudioTimeupdate(e, canvas, waveformOverlayColour, waveformColour)
    );
  }

  onConfigChanged(config => applyAudioConfig(config, canvas, canvasDisplayToggle, log));

  requestConfig()
    .then(config => applyAudioConfig(config, canvas, canvasDisplayToggle, log))
    .catch(error => log.error(`Failed to read the waveform config: ${error}`));
}

export function createCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.style.display = 'none';
  canvas.classList.add('waveform');

  const progbar = document.querySelector('div.progbar');
  if (progbar) {
    progbar.classList.add('waveform');

    const div = document.createElement('div');
    div.append(canvas);
    progbar.prepend(div);
  }
  return canvas;
}

export function createCanvasDisplayToggle(): HTMLInputElement {
  const toggle = document.createElement('input');

  toggle.setAttribute('title', 'toggle waveform display');
  toggle.setAttribute('type', 'checkbox');
  toggle.setAttribute('class', 'bes-toggle');
  toggle.setAttribute('id', 'switch');

  const label = document.createElement('label');
  label.setAttribute('class', 'bes-toggle');
  label.htmlFor = 'switch';
  label.innerHTML = 'Toggle';

  const toggle_div = document.createElement('div');
  toggle_div.append(toggle);
  toggle_div.append(label);

  const inlineplayer = document.querySelector('div.controls');
  if (inlineplayer) {
    inlineplayer.append(toggle_div);
  }

  return toggle;
}

export function createBpmDisplay(): HTMLDivElement {
  const bpmDisplay = document.createElement('div');
  bpmDisplay.setAttribute('class', 'bpm');

  const inlineplayer = document.querySelector('div.progbar');
  if (inlineplayer) {
    inlineplayer.append(bpmDisplay);
  }

  return bpmDisplay;
}

export function fillBar(
  canvas: HTMLCanvasElement,
  amplitude: number,
  index: number,
  numElements: number,
  colour: string = 'white'
): void {
  const ctx = canvas.getContext('2d')!;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = colour;

  const graphHeight = canvas.height * amplitude;
  const barWidth = canvas.width / numElements;
  const position = index * barWidth;
  ctx.fillRect(position, canvas.height, barWidth, -graphHeight);
}

export function drawOverlay(
  canvas: HTMLCanvasElement,
  progress: number,
  colour: string = 'red',
  clearColour: string = 'black'
): void {
  const ctx = canvas.getContext('2d')!;
  ctx.globalCompositeOperation = 'source-atop';
  ctx.fillStyle = clearColour;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, canvas.width * progress, canvas.height);
}

export function invertColour(colour: string): string {
  const rgb = colour.split('rgb(')[1].split(')')[0].split(',');

  const r = parseInt((255 - parseInt(rgb[0])).toString());
  const g = parseInt((255 - parseInt(rgb[1])).toString());
  const b = parseInt((255 - parseInt(rgb[2])).toString());

  return `rgb(${r},${g},${b})`;
}
