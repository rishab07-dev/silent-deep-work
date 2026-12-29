/**
 * Local Web Audio API Soundscape & Check-In Chime Engine.
 * Zero external audio assets required; runs 100% locally in the browser.
 */
export function createAmbientAudio() {
  let ctx = null;
  let masterGain = null;
  let activeNodes = [];
  let currentSound = 'off';
  let volume = 0.35;

  function ensureContext() {
    if (!ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      ctx = new AudioCtx();
      masterGain = ctx.createGain();
      masterGain.gain.value = volume;
      masterGain.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
  }

  function stopCurrent() {
    for (const node of activeNodes) {
      try {
        if (typeof node.stop === 'function') node.stop();
        node.disconnect();
      } catch {
        // Ignore already stopped nodes
      }
    }
    activeNodes = [];
  }

  function createNoiseBuffer(seconds = 3, type = 'white') {
    const sampleRate = ctx.sampleRate;
    const length = sampleRate * seconds;
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    let lastOut = 0;
    for (let i = 0; i < length; i += 1) {
      const white = Math.random() * 2 - 1;
      if (type === 'brown') {
        lastOut = (lastOut + 0.02 * white) / 1.02;
        data[i] = lastOut * 3.2;
      } else {
        data[i] = white * 0.6;
      }
    }
    return buffer;
  }

  function playRain() {
    const src = ctx.createBufferSource();
    src.buffer = createNoiseBuffer(4, 'white');
    src.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 1100;
    filter.Q.value = 0.55;

    const gain = ctx.createGain();
    gain.gain.value = 0.35;

    src.connect(filter);
    filter.connect(gain);
    gain.connect(masterGain);
    src.start();
    activeNodes.push(src, filter, gain);
  }

  function playBrownNoise() {
    const src = ctx.createBufferSource();
    src.buffer = createNoiseBuffer(4, 'brown');
    src.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 420;

    const gain = ctx.createGain();
    gain.gain.value = 0.55;

    src.connect(filter);
    filter.connect(gain);
    gain.connect(masterGain);
    src.start();
    activeNodes.push(src, filter, gain);
  }

  function playLofiPad() {
    // Warm minor-7th ambient drone (A2, C3, E3, G3)
    const freqs = [110, 130.81, 164.81, 196.0];
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 520;

    const padGain = ctx.createGain();
    padGain.gain.value = 0.12;

    filter.connect(padGain);
    padGain.connect(masterGain);
    activeNodes.push(filter, padGain);

    for (const freq of freqs) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      osc.connect(filter);
      osc.start();
      activeNodes.push(osc);
    }
  }

  function setSound(sound) {
    currentSound = sound;
    if (sound === 'off') {
      stopCurrent();
      return;
    }
    ensureContext();
    stopCurrent();
    if (sound === 'rain') playRain();
    else if (sound === 'brown') playBrownNoise();
    else if (sound === 'lofi') playLofiPad();
  }

  function setVolume(val) {
    volume = Math.max(0, Math.min(1, val));
    if (masterGain && ctx) {
      masterGain.gain.setTargetAtTime(volume, ctx.currentTime, 0.05);
    }
  }

  function playChime() {
    ensureContext();
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99]; // C5 -> E5 -> G5
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;

      const start = now + idx * 0.14;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.1);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 1.15);
    });
  }

  return {
    getSound: () => currentSound,
    setSound,
    setVolume,
    playChime,
  };
}
