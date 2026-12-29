import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDomNodes, cleanupTestNodes, eventually } from './utils';
import {
  createCanvas,
  createCanvasDisplayToggle,
  createBpmDisplay,
  invertColour,
  toggleWaveformCanvas,
  applyAudioConfig,
  initAudioFeatures,
  extractTrackId,
  generateAudioFeatures,
  drawOverlay
} from '../src/audioFeatures';
import { analyze } from 'web-audio-beat-detector';

vi.mock('web-audio-beat-detector', () => ({
  analyze: vi.fn()
}));

vi.mock('../src/logger', () => ({
  default: class MockLogger {
    info = vi.fn();
    error = vi.fn();
    debug = vi.fn();
    warn = vi.fn();
  },
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn()
  }))
}));

describe('AudioFeatures', () => {
  beforeEach(() => {
    globalThis.chrome = {
      runtime: { sendMessage: vi.fn().mockResolvedValue({ displayWaveform: true }) }
    } as any;

    globalThis.AudioContext = vi.fn(function () {
      return {
        decodeAudioData: vi.fn().mockResolvedValue({}),
        createAnalyser: vi.fn(),
        createBufferSource: vi.fn(),
        close: vi.fn()
      };
    }) as any;

    createDomNodes(`
      <audio></audio>
      <div class="progbar"></div>
      <div class="controls"></div>
      <h2 class="trackTitle" style="color: rgb(255,255,255);">Test Title</h2>
    `);
  });

  afterEach(() => {
    cleanupTestNodes();
    vi.restoreAllMocks();
    delete (globalThis as any).AudioContext;
  });

  it('should initialize AudioFeatures functionality', () => {
    expect(() => initAudioFeatures()).not.toThrow();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ contentScriptQuery: 'requestConfig' });
  });

  it('should invert colors correctly', () => {
    let inverted = invertColour('rgb(255,255,255)');
    expect(inverted).toBe('rgb(0,0,0)');

    inverted = invertColour('rgb(0,0,0)');
    expect(inverted).toBe('rgb(255,255,255)');
  });

  it('should toggle waveform canvas display', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({ displayWaveform: false });

    await toggleWaveformCanvas({ error: vi.fn() } as any);

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      contentScriptQuery: 'toggleSetting',
      setting: 'displayWaveform'
    });
  });

  it('should report a failed toggle rather than throwing at the click handler', async () => {
    const log = { error: vi.fn() };
    vi.mocked(chrome.runtime.sendMessage).mockRejectedValue(new Error('no backend'));

    await expect(toggleWaveformCanvas(log as any)).resolves.toBeUndefined();

    expect(log.error).toHaveBeenCalled();
  });

  it('should follow the setting when it is changed somewhere else on the page', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({ displayWaveform: true });
    initAudioFeatures();

    const canvas = document.querySelector('canvas.waveform') as HTMLCanvasElement;
    const displayToggle = document.getElementById('switch') as HTMLInputElement;
    await vi.waitFor(() => expect(canvas.style.display).toBe('inherit'));
    expect(displayToggle.checked).toBe(true);

    const { toggleSetting } = await import('../src/config');
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({ displayWaveform: false });
    await toggleSetting('displayWaveform');

    expect(canvas.style.display).toBe('none');
    expect(displayToggle.checked).toBe(false);
  });

  it('should apply audio configuration correctly', () => {
    const canvasFake = { style: { display: 'inherit' } };
    const displayToggle = { checked: false };
    const mockLog = { info: vi.fn() };

    applyAudioConfig({ displayWaveform: false }, canvasFake as any, displayToggle as any, mockLog as any);
    expect(canvasFake.style.display).toBe('none');
  });

  it('should create audio UI components without throwing', () => {
    expect(() => createCanvas()).not.toThrow();
    expect(() => createCanvasDisplayToggle()).not.toThrow();
    expect(() => createBpmDisplay()).not.toThrow();
  });
});

describe('extractTrackId', () => {
  it('should read the track id from a Bandcamp stream url', () => {
    expect(extractTrackId('https://t4.bcbits.com/stream/somehash/mp3-128/3877359137?p=0&ts=1&t=abc')).toBe(3877359137);
  });

  it('should read the track id when the url carries no query string', () => {
    expect(extractTrackId('https://t4.bcbits.com/stream/somehash/mp3-128/1234')).toBe(1234);
  });

  it('should return nothing for a url that is not a stream', () => {
    expect(extractTrackId('https://example.com/audio.mp3')).toBeNull();
  });

  it('should return nothing when the stream path is too short to hold an id', () => {
    expect(extractTrackId('https://t4.bcbits.com/stream/test-audio.mp3')).toBeNull();
  });

  it('should return nothing when the final segment is not a number', () => {
    expect(extractTrackId('https://t4.bcbits.com/stream/somehash/mp3-128/notanid')).toBeNull();
  });
});

describe('AudioFeatures - waveform and bpm generation', () => {
  let canvas: HTMLCanvasElement;
  let audio: HTMLAudioElement;
  let mockContext: any;
  let originalChromeRuntime: any;
  let cachedMetadata: { waveform: number[]; bpm: number } | null;

  beforeEach(() => {
    createDomNodes(`
      <canvas class="waveform" width="600" height="30"></canvas>
      <audio></audio>
      <div class="bpm-number"></div>
    `);

    canvas = document.querySelector('canvas.waveform') as HTMLCanvasElement;
    audio = document.querySelector('audio') as HTMLAudioElement;

    // Mock canvas context
    mockContext = {
      fillStyle: '',
      fillRect: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn()
    };

    canvas.getContext = vi.fn().mockReturnValue(mockContext);

    vi.mocked(analyze).mockResolvedValue(120);

    cachedMetadata = null;
    originalChromeRuntime = (globalThis as any).chrome.runtime;
    (globalThis as any).chrome.runtime = {
      ...originalChromeRuntime,
      sendMessage: vi.fn((message: any, callback?: (data: { data: number[] }) => void) => {
        if (message.contentScriptQuery === 'fetchTrackMetadata') return Promise.resolve(cachedMetadata);

        callback?.({ data: Array.from(new Uint8Array(1024)) });
        return Promise.resolve();
      })
    };

    // Mock AudioContext
    globalThis.AudioContext = vi.fn(function () {
      return {
        decodeAudioData: vi.fn().mockResolvedValue({
          length: 44100,
          sampleRate: 44100,
          numberOfChannels: 2,
          getChannelData: vi.fn().mockReturnValue(new Float32Array(44100))
        }),
        createAnalyser: vi.fn(() => ({
          fftSize: 2048,
          connect: vi.fn(),
          disconnect: vi.fn(),
          getByteTimeDomainData: vi.fn()
        })),
        createBufferSource: vi.fn(() => ({
          buffer: null,
          connect: vi.fn(),
          start: vi.fn()
        })),
        destination: {},
        close: vi.fn()
      };
    }) as any;
  });

  afterEach(() => {
    cleanupTestNodes();
    vi.restoreAllMocks();
    delete (globalThis as any).AudioContext;
    (globalThis as any).chrome.runtime = originalChromeRuntime;
  });

  describe('waveform rendering', () => {
    it('should generate waveform on canvas', async () => {
      const bpmCallback = vi.fn();
      const currentTarget = { value: undefined as string | undefined };

      audio.src = 'https://t4.bcbits.com/stream/test-audio.mp3';

      await generateAudioFeatures(() => audio, canvas, bpmCallback, '#e2e2e6', console as any, currentTarget, {
        urlFormatter: () => ({ stream: { type: 'direct-path' as const, path: 'test-audio.mp3' } })
      });

      await eventually(() => expect(mockContext.fillRect).toHaveBeenCalled());
    });

    it('should use 100 datapoints for waveform (RMS analysis)', async () => {
      const bpmCallback = vi.fn();
      const currentTarget = { value: undefined as string | undefined };

      audio.src = 'https://t4.bcbits.com/stream/test-audio.mp3';

      await generateAudioFeatures(() => audio, canvas, bpmCallback, '#e2e2e6', console as any, currentTarget, {
        urlFormatter: () => ({ stream: { type: 'direct-path' as const, path: 'test-audio.mp3' } })
      });

      await eventually(() => expect(mockContext.fillRect).toHaveBeenCalledTimes(100));
    });
  });

  describe('progress overlay', () => {
    it('should draw overlay showing played portion', () => {
      const waveformColour = '#e2e2e6';
      const overlayColour = '#5b53e8';

      canvas.width = 600;
      canvas.height = 30;

      // 50% progress
      drawOverlay(canvas, 0.5, overlayColour, waveformColour);

      // Should draw purple overlay over left half
      expect(mockContext.fillRect).toHaveBeenCalled();
    });

    it('should use purple accent color for played portion', () => {
      const waveformColour = '#e2e2e6';
      const overlayColour = '#5b53e8'; // Purple accent

      drawOverlay(canvas, 0.5, overlayColour, waveformColour);

      expect(mockContext.fillStyle).toBe(overlayColour);
    });

    it('should update overlay as progress changes', () => {
      const waveformColour = '#e2e2e6';
      const overlayColour = '#5b53e8';

      // 25% progress
      drawOverlay(canvas, 0.25, overlayColour, waveformColour);

      mockContext.fillRect.mockClear();

      // 75% progress
      drawOverlay(canvas, 0.75, overlayColour, waveformColour);

      expect(mockContext.fillRect).toHaveBeenCalled();
    });
  });

  describe('bpm detection', () => {
    it('should call BPM callback with detected tempo', async () => {
      vi.mocked(analyze).mockResolvedValue(128);

      const bpmCallback = vi.fn();
      const currentTarget = { value: undefined as string | undefined };

      audio.src = 'https://t4.bcbits.com/stream/test-audio.mp3';

      await generateAudioFeatures(() => audio, canvas, bpmCallback, '#e2e2e6', console as any, currentTarget, {
        urlFormatter: () => ({ stream: { type: 'direct-path' as const, path: 'test-audio.mp3' } })
      });

      await eventually(() => expect(bpmCallback).toHaveBeenCalledWith(128));
    });

    it('should handle BPM detection errors gracefully', async () => {
      vi.mocked(analyze).mockRejectedValue(new Error('no beats found'));

      const bpmCallback = vi.fn();
      const currentTarget = { value: undefined as string | undefined };

      audio.src = 'https://t4.bcbits.com/stream/test-audio.mp3';

      await expect(
        generateAudioFeatures(() => audio, canvas, bpmCallback, '#e2e2e6', console as any, currentTarget, {
          urlFormatter: () => ({ stream: { type: 'direct-path' as const, path: 'test-audio.mp3' } })
        })
      ).resolves.not.toThrow();

      await new Promise(resolve => setTimeout(resolve, 0));

      expect(bpmCallback).toHaveBeenCalledWith(null);
      expect(bpmCallback).toHaveBeenCalledTimes(1);
    });
  });

  describe('metadata caching', () => {
    const streamUrl = (trackId: number) => `https://t4.bcbits.com/stream/somehash/mp3-128/${trackId}?p=0&ts=1`;

    const messagesFor = (query: string) =>
      vi
        .mocked((globalThis as any).chrome.runtime.sendMessage)
        .mock.calls.filter(([message]: [any]) => message.contentScriptQuery === query);

    const analyse = (trackId: number, bpmCallback = vi.fn(), onWaveformReady = vi.fn()) =>
      generateAudioFeatures(
        () => audio,
        canvas,
        bpmCallback,
        '#e2e2e6',
        console as any,
        { value: undefined as string | undefined },
        {
          onWaveformReady,
          urlFormatter: audioSrc => ({ stream: { type: 'direct-path' as const, path: audioSrc.split('stream/')[1] } })
        }
      );

    it('should look the track up in the cache before analysing it', async () => {
      audio.src = streamUrl(1001);

      await analyse(1001);

      expect(messagesFor('fetchTrackMetadata')[0][0]).toMatchObject({ trackId: 1001 });
    });

    it('should use cached metadata instead of downloading and analysing the audio', async () => {
      cachedMetadata = { waveform: [0.1, 0.5, 1], bpm: 128 };
      audio.src = streamUrl(1002);
      const bpmCallback = vi.fn();

      await analyse(1002, bpmCallback);

      expect(bpmCallback).toHaveBeenCalledWith(128);
      expect(messagesFor('renderBuffer')).toEqual([]);
    });

    it('should draw the cached waveform', async () => {
      cachedMetadata = { waveform: [0.1, 0.5, 1], bpm: 128 };
      audio.src = streamUrl(1003);

      const ready = vi.fn(() => expect(mockContext.fillRect).toHaveBeenCalledTimes(3));
      await analyse(1003, vi.fn(), ready);

      expect(ready).toHaveBeenCalledOnce();

      expect(mockContext.fillRect).toHaveBeenCalledTimes(3);
    });

    it('should not draw a cache result that belongs to the previous track', async () => {
      cachedMetadata = { waveform: [0.1, 0.5, 1], bpm: 128 };
      audio.src = streamUrl(1005);
      const ready = vi.fn();
      const pending = analyse(1005, vi.fn(), ready);
      audio.src = streamUrl(1006);
      await pending;

      expect(mockContext.fillRect).not.toHaveBeenCalled();
      expect(ready).not.toHaveBeenCalled();
    });

    it('should send freshly analysed metadata back to the cache', async () => {
      audio.src = streamUrl(1004);

      const ready = vi.fn(() => expect(mockContext.fillRect).toHaveBeenCalledTimes(100));
      await analyse(1004, vi.fn(), ready);
      await eventually(() => expect(ready).toHaveBeenCalledOnce());

      await eventually(() => expect(messagesFor('postTrackMetadata').length).toBe(1));
      const [message] = messagesFor('postTrackMetadata')[0];
      expect(message).toMatchObject({ trackId: 1004, bpm: 120 });
      expect(message.waveform).toHaveLength(100);
    });

    it('should not cache anything for a track it cannot identify', async () => {
      audio.src = 'https://example.com/not-a-bandcamp-stream.mp3';

      await analyse(0);

      expect(messagesFor('fetchTrackMetadata')).toEqual([]);
      await eventually(() => expect(messagesFor('postTrackMetadata')).toEqual([]));
    });
  });

  describe('waveform colours', () => {
    it('should use grey (#e2e2e6) for base waveform', async () => {
      const bpmCallback = vi.fn();
      const currentTarget = { value: undefined as string | undefined };
      const waveformColour = '#e2e2e6';

      audio.src = 'https://t4.bcbits.com/stream/test-audio.mp3';

      await generateAudioFeatures(() => audio, canvas, bpmCallback, waveformColour, console as any, currentTarget, {
        urlFormatter: () => ({ stream: { type: 'direct-path' as const, path: 'test-audio.mp3' } })
      });

      await eventually(() => expect(mockContext.fillStyle).toBe(waveformColour));
    });

    it('should use purple (#5b53e8) for progress overlay', () => {
      const waveformColour = '#e2e2e6';
      const overlayColour = '#5b53e8'; // Purple accent

      drawOverlay(canvas, 0.5, overlayColour, waveformColour);

      expect(mockContext.fillRect).toHaveBeenLastCalledWith(0, 0, canvas.width * 0.5, canvas.height);
      expect(mockContext.fillStyle).toBe(overlayColour);
    });
  });
});

describe('waveform colour source', () => {
  const setTheme = (name: string | null) => {
    if (name === null) document.documentElement.removeAttribute('data-bes-theme');
    else document.documentElement.setAttribute('data-bes-theme', name);
  };

  afterEach(() => {
    setTheme(null);
    document.documentElement.removeAttribute('style');
    document.querySelectorAll('h2.trackTitle').forEach(node => node.remove());
  });

  const addTrackTitle = (colour: string) => {
    const title = document.createElement('h2');
    title.className = 'trackTitle';
    title.style.color = colour;
    document.body.appendChild(title);
  };

  it('derives from the page under the default theme', async () => {
    setTheme('light');
    addTrackTitle('rgb(51, 51, 51)');
    const { isThemeActive } = await import('../src/theme');

    expect(isThemeActive()).toBe(false);
  });

  it('treats a non-default theme as active', async () => {
    setTheme('dark');
    const { isThemeActive } = await import('../src/theme');

    expect(isThemeActive()).toBe(true);
  });

  it('reads token values off the root element', async () => {
    setTheme('dark');
    document.documentElement.setAttribute('style', '--bes-text-max: #ffffff; --bes-accent: #0cacd7;');
    const { themeToken } = await import('../src/theme');

    expect(themeToken('textMax')).toBe('#ffffff');
    expect(themeToken('accent')).toBe('#0cacd7');
  });
});
