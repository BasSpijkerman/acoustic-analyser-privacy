// Resonote's live spectrum, in the browser.
// The microphone, read through the Web Audio analyser with the browser's voice
// processing off; averaged in power; drawn on a log-frequency chart, or as a
// spectrogram. Nothing leaves the page.
//
// Levels are dBFS as the app reads them: a full-scale sine on a bin centre is
// 0 dBFS. The analyser scales by 1/N and windows with a Blackman window whose
// coherent gain is 0.42, so its reading is 20*log10(2/0.42) = 13.56 dB below.
(function () {
  'use strict';

  var FFT = 8192;
  var DB_OFFSET = 20 * Math.log10(2 / 0.42);
  var DB_MIN = -110;
  var DB_MAX = 0;
  var F_MIN = 20;
  var TAU_SPECTRUM = 0.35; // s: the trace's averaging, in power
  var TAU_LEVEL = 0.5; // s: the level's averaging, in power
  var READOUT_EVERY = 0.4; // s between updates of the figures above the chart
  var CLEAR_DB = 20; // a peak this far over the levels around it is clear
  var CLEAR_HOLD = 0.3; // s a clear peak must hold before it is named
  // The page's language: its words, and the decimal comma in Dutch.
  var NL = document.documentElement.lang === 'nl';
  var TEXT = NL ? {
    none: 'Deze browser kan de microfoon hier niet openen. Probeer een recente Safari, Chrome, Edge of Firefox.',
    asking: 'Toestemming vragen voor de microfoon…',
    listening: 'Luistert. Tik op een piek om hem te horen. Niets verlaat je browser.',
    refused: 'De microfoon is geweigerd. Sta hem toe in de adresbalk en probeer het opnieuw.',
    failed: 'De microfoon kon niet worden geopend: ',
    resume: 'Verder', pause: 'Pauze', now: 'nu', time: '← tijd'
  } : {
    none: 'This browser cannot open the microphone here. Try a recent Safari, Chrome, Edge or Firefox.',
    asking: 'Asking for the microphone…',
    listening: 'Listening. Tap a peak to hear it. Nothing leaves your browser.',
    refused: 'The microphone was refused. Allow it in the address bar and try again.',
    failed: 'The microphone could not be opened: ',
    resume: 'Resume', pause: 'Pause', now: 'now', time: '← time'
  };

  function fixed(x, digits) {
    var t = x.toFixed(digits);
    return NL ? t.replace('.', ',') : t;
  }

  var NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  // The app's own spectrogram scale, light form (lib/ui/colormap.dart).
  var RAMP = [
    0xf5fdf6, 0xddefe0, 0xc6e1c9, 0xa6d7ab, 0x77cf84, 0x34c759, 0x1eb55f,
    0x07a360, 0x139060, 0x0b7e5a, 0x076d53, 0x065c4a, 0x064c40, 0x013d35,
    0x022e2a, 0x00201f
  ];
  var LUT = buildLut(RAMP, 256);
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function buildLut(stops, n) {
    var out = new Uint8ClampedArray(n * 3);
    for (var i = 0; i < n; i++) {
      var t = (i / (n - 1)) * (stops.length - 1);
      var s = Math.min(Math.floor(t), stops.length - 2);
      var f = t - s;
      for (var c = 0; c < 3; c++) {
        var sh = 16 - 8 * c;
        var a = (stops[s] >> sh) & 255;
        var b = (stops[s + 1] >> sh) & 255;
        out[i * 3 + c] = a + (b - a) * f;
      }
    }
    return out;
  }

  function noteOf(hz, a4) {
    var m = 69 + 12 * Math.log2(hz / a4);
    var r = Math.round(m);
    var cents = (m - r) * 100;
    var name = NOTE_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1);
    return { name: name, cents: cents };
  }

  function fmtHz(hz) {
    if (hz >= 10000) return fixed(hz / 1000, 1) + ' kHz';
    if (hz >= 1000) return fixed(hz / 1000, 2) + ' kHz';
    if (hz >= 100) return fixed(hz, 1) + ' Hz';
    return fixed(hz, 2) + ' Hz';
  }

  function fmtCents(c) {
    var v = Math.round(c);
    return (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v) + ' ¢';
  }

  function Spectrum(root) {
    this.root = root;
    this.canvas = root.querySelector('canvas.rs-chart');
    this.ctx = this.canvas.getContext('2d');
    this.btnStart = root.querySelector('[data-rs=start]');
    this.btnPause = root.querySelector('[data-rs=pause]');
    this.viewBtns = root.querySelectorAll('[data-rs-view]');
    this.out = {
      level: root.querySelector('[data-rs=level]'),
      peak: root.querySelector('[data-rs=peak]'),
      note: root.querySelector('[data-rs=note]'),
      rate: root.querySelector('[data-rs=rate]'),
      status: root.querySelector('[data-rs=status]')
    };
    this.view = 'spectrum';
    this.running = false;
    this.paused = false;
    this.a4 = 440;
    this.cursor = null; // {x, y} in CSS pixels while a pointer is over the chart
    this.selected = null; // a peak the user picked: {hz}
    this.peaks = [];
    this.fs = 48000;
    this.bins = FFT / 2;
    this.power = null;
    this.db = new Float32Array(this.bins);
    this.raw = new Float32Array(this.bins);
    this.time = new Float32Array(FFT);
    this.spec = null; // spectrogram bitmap (one column per frame)
    this.demoT = 0;
    this.bind();
    this.resize();
    this.frame = this.frame.bind(this);
    requestAnimationFrame(this.frame);
  }

  Spectrum.prototype.bind = function () {
    var self = this;
    if (this.btnStart) this.btnStart.addEventListener('click', function () { self.start(); });
    if (this.btnPause) this.btnPause.addEventListener('click', function () { self.togglePause(); });
    Array.prototype.forEach.call(this.viewBtns, function (b) {
      b.addEventListener('click', function () { self.setView(b.getAttribute('data-rs-view')); });
    });
    if (window.ResizeObserver) new ResizeObserver(function () { self.resize(); }).observe(this.canvas);
    else window.addEventListener('resize', function () { self.resize(); });
    this.canvas.addEventListener('pointermove', function (e) {
      var r = self.canvas.getBoundingClientRect();
      self.cursor = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    this.canvas.addEventListener('pointerleave', function () { self.cursor = null; });
    this.canvas.addEventListener('click', function (e) {
      var r = self.canvas.getBoundingClientRect();
      self.pick(e.clientX - r.left, e.clientY - r.top);
    });
  };

  Spectrum.prototype.setView = function (v) {
    this.view = v;
    Array.prototype.forEach.call(this.viewBtns, function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-rs-view') === v ? 'true' : 'false');
    });
    this.root.setAttribute('data-view', v);
  };

  Spectrum.prototype.status = function (text) {
    if (this.out.status) this.out.status.textContent = text;
  };

  Spectrum.prototype.start = function () {
    var self = this;
    if (this.running) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.status(TEXT.none);
      return;
    }
    this.status(TEXT.asking);
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }
    }).then(function (stream) {
      var AC = window.AudioContext || window.webkitAudioContext;
      var ac = new AC();
      var src = ac.createMediaStreamSource(stream);
      var an = ac.createAnalyser();
      an.fftSize = FFT;
      an.smoothingTimeConstant = 0;
      an.minDecibels = -160;
      an.maxDecibels = 0;
      src.connect(an);
      self.ac = ac;
      self.an = an;
      self.stream = stream;
      self.fs = ac.sampleRate;
      self.bins = an.frequencyBinCount;
      self.raw = new Float32Array(self.bins);
      self.db = new Float32Array(self.bins);
      self.power = null;
      self.time = new Float32Array(an.fftSize);
      self.running = true;
      var sc = self.spec.getContext('2d');
      sc.fillStyle = '#f5fdf6';
      sc.fillRect(0, 0, self.spec.width, self.spec.height);
      self.root.classList.add('is-live');
      if (self.out.rate) self.out.rate.textContent = fixed(self.fs / 1000, 1) + ' kHz · FFT ' + FFT;
      self.status(TEXT.listening);
      if (ac.state === 'suspended') ac.resume();
    }).catch(function (err) {
      self.status(err && err.name === 'NotAllowedError'
        ? TEXT.refused
        : TEXT.failed + (err && err.message ? err.message : err));
    });
  };

  Spectrum.prototype.togglePause = function () {
    if (!this.running) return;
    this.paused = !this.paused;
    this.btnPause.setAttribute('aria-pressed', this.paused ? 'true' : 'false');
    this.btnPause.textContent = this.paused ? TEXT.resume : TEXT.pause;
  };

  // The chart's plot area, in CSS pixels.
  Spectrum.prototype.layout = function () {
    var w = this.cssW, h = this.cssH;
    var left = 40, right = 12, top = 12, bottom = 26;
    return { x: left, y: top, w: Math.max(10, w - left - right), h: Math.max(10, h - top - bottom) };
  };

  Spectrum.prototype.fMax = function () {
    return Math.min(20000, this.fs / 2);
  };

  Spectrum.prototype.xOf = function (hz, p) {
    var a = Math.log(F_MIN), b = Math.log(this.fMax());
    return p.x + (Math.log(hz) - a) / (b - a) * p.w;
  };

  Spectrum.prototype.hzOf = function (x, p) {
    var a = Math.log(F_MIN), b = Math.log(this.fMax());
    return Math.exp(a + (x - p.x) / p.w * (b - a));
  };

  Spectrum.prototype.yOfHz = function (hz, p) {
    var a = Math.log(F_MIN), b = Math.log(this.fMax());
    return p.y + p.h * (1 - (Math.log(hz) - a) / (b - a));
  };

  Spectrum.prototype.hzOfY = function (y, p) {
    var a = Math.log(F_MIN), b = Math.log(this.fMax());
    return Math.exp(a + (1 - (y - p.y) / p.h) * (b - a));
  };

  Spectrum.prototype.yOf = function (db, p) {
    var t = (db - DB_MIN) / (DB_MAX - DB_MIN);
    return p.y + p.h * (1 - Math.max(0, Math.min(1, t)));
  };

  Spectrum.prototype.resize = function () {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var r = this.canvas.getBoundingClientRect();
    this.cssW = Math.max(200, r.width);
    this.cssH = Math.max(160, r.height);
    this.dpr = dpr;
    this.canvas.width = Math.round(this.cssW * dpr);
    this.canvas.height = Math.round(this.cssH * dpr);
    var p = this.layout();
    // The spectrogram's bitmap: one device pixel per column, one per row.
    var sw = Math.round(p.w * dpr), sh = Math.round(p.h * dpr);
    var old = this.spec;
    this.spec = document.createElement('canvas');
    this.spec.width = Math.max(1, sw);
    this.spec.height = Math.max(1, sh);
    var sctx = this.spec.getContext('2d');
    sctx.fillStyle = '#f5fdf6';
    sctx.fillRect(0, 0, sw, sh);
    if (old) sctx.drawImage(old, 0, 0, sw, sh);
    this.specCol = sctx.createImageData(1, Math.max(1, sh));
  };

  // One analyser reading, averaged in power over TAU_SPECTRUM, whatever the
  // frame rate.
  Spectrum.prototype.read = function (dt) {
    var an = this.an;
    an.getFloatFrequencyData(this.raw);
    an.getFloatTimeDomainData(this.time);
    var n = this.bins;
    if (!this.power) this.power = new Float64Array(n);
    var alpha = 1 - Math.exp(-dt / TAU_SPECTRUM);
    for (var k = 0; k < n; k++) {
      var d = this.raw[k];
      var p = isFinite(d) ? Math.pow(10, (d + DB_OFFSET) / 10) : 1e-20;
      this.power[k] = this.power[k] === 0 ? p : this.power[k] + alpha * (p - this.power[k]);
      this.db[k] = 10 * Math.log10(this.power[k] + 1e-20);
    }
    // Broadband level: the RMS of the last block, as dBFS of a sine's peak.
    var s = 0;
    for (var i = 0; i < this.time.length; i++) s += this.time[i] * this.time[i];
    var ms = 2 * s / this.time.length; // a sine's peak squared
    var b = 1 - Math.exp(-dt / TAU_LEVEL);
    this.levelPow = this.levelPow == null ? ms : this.levelPow + b * (ms - this.levelPow);
    this.levelDb = 10 * Math.log10(this.levelPow + 1e-24);
  };

  // A quiet, moving picture before the microphone is on: a sung A with its
  // harmonics over a falling noise floor. Clearly labelled as a demo.
  Spectrum.prototype.demo = function () {
    var n = this.bins, df = this.fs / FFT;
    this.demoT += reduceMotion ? 0 : 0.016;
    var vib = 1 + 0.004 * Math.sin(this.demoT * 2 * Math.PI * 5.2);
    var f0 = 220 * vib;
    for (var k = 0; k < n; k++) {
      var f = Math.max(k * df, 1);
      var floor = -92 - 9 * Math.log10(f / 100) + 2.5 * Math.sin(k * 1.7 + this.demoT * 3) + 2 * Math.sin(k * 0.37);
      var pw = Math.pow(10, floor / 10);
      for (var h = 1; h <= 12; h++) {
        var fh = f0 * h;
        if (fh > this.fs / 2) break;
        var lv = -12 - 4.5 * (h - 1) - (h === 3 ? 6 : 0) + 2 * Math.sin(this.demoT * 1.3 + h);
        var off = (f - fh) / df;
        if (Math.abs(off) < 4) pw += Math.pow(10, lv / 10) * Math.exp(-off * off / 1.4);
      }
      this.db[k] = 10 * Math.log10(pw);
    }
    this.levelDb = -14;
  };

  // Peaks: local maxima that stand 10 dB over the median around them, kept
  // apart by a sixth of an octave, loudest six. Refined by a parabola.
  Spectrum.prototype.findPeaks = function () {
    var n = this.bins, df = this.fs / FFT, db = this.db;
    var kMin = Math.max(2, Math.ceil(F_MIN / df)), kMax = Math.min(n - 3, Math.floor(this.fMax() / df));
    var cand = [];
    for (var k = kMin; k <= kMax; k++) {
      var v = db[k];
      if (v < -90 || v < db[k - 1] || v < db[k + 1] || v < db[k - 2] || v < db[k + 2]) continue;
      // The floor: the lower of the levels a third of an octave away.
      var kl = Math.max(1, Math.round(k / 1.26)), kh = Math.min(n - 1, Math.round(k * 1.26));
      var floor = Math.min(db[kl], db[kh]);
      if (v - floor < 10) continue;
      var a = db[k - 1], b = v, c = db[k + 1];
      var den = a - 2 * b + c;
      var d = den !== 0 ? 0.5 * (a - c) / den : 0;
      d = Math.max(-0.5, Math.min(0.5, d));
      cand.push({ hz: (k + d) * df, db: b - 0.25 * (a - c) * d, prom: v - floor });
    }
    cand.sort(function (x, y) { return y.db - x.db; });
    var kept = [];
    for (var i = 0; i < cand.length && kept.length < 6; i++) {
      var ok = true;
      for (var j = 0; j < kept.length; j++) {
        if (Math.abs(Math.log2(cand[i].hz / kept[j].hz)) < 1 / 6) { ok = false; break; }
      }
      if (ok) kept.push(cand[i]);
    }
    this.peaks = kept;
  };

  // The peak named above the chart: the loudest, only once it is clear (well
  // over the levels around it, and loud enough) and has held its place a
  // moment. Otherwise none.
  Spectrum.prototype.trackClear = function (dt) {
    var top = this.peaks[0];
    var clear = top && top.prom >= CLEAR_DB && top.db > -75 ? top : null;
    if (clear && this.cand && Math.abs(Math.log2(clear.hz / this.cand.hz)) < 1 / 24) {
      this.candFor += dt;
      this.cand = clear;
    } else {
      this.cand = clear;
      this.candFor = 0;
    }
    this.clearPeak = this.cand && this.candFor >= CLEAR_HOLD ? this.cand : null;
  };

  Spectrum.prototype.pick = function (x, y) {
    var p = this.layout();
    var sg = this.view === 'spectrogram';
    if (x < p.x || x > p.x + p.w || y < p.y || y > p.y + p.h) return;
    var best = null, bestD = 28;
    for (var i = 0; i < this.peaks.length; i++) {
      var pk = this.peaks[i];
      var d;
      if (sg) d = Math.abs(this.yOfHz(pk.hz, p) - y);
      else d = Math.abs(this.xOf(pk.hz, p) - x);
      if (d < bestD) { bestD = d; best = pk; }
    }
    var hz = best ? best.hz : (sg ? this.hzOfY(y, p) : this.hzOf(x, p));
    var sel = { hz: hz };
    this.selected = sel;
    this.play(hz);
    var self = this;
    setTimeout(function () { if (self.selected === sel) self.selected = null; }, 2500);
  };

  // A tapped frequency, heard as a pure tone for a second and a half.
  Spectrum.prototype.play = function (hz) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!this.ac) this.ac = new AC();
    var ac = this.ac;
    if (ac.state === 'suspended') ac.resume();
    if (this.tone) { try { this.tone.stop(); } catch (e) {} }
    var o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime;
    o.frequency.value = hz;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.18, t + 0.03);
    g.gain.setValueAtTime(0.18, t + 1.3);
    g.gain.linearRampToValueAtTime(0, t + 1.5);
    o.connect(g).connect(ac.destination);
    o.start(t);
    o.stop(t + 1.55);
    this.tone = o;
  };

  Spectrum.prototype.frame = function (now) {
    requestAnimationFrame(this.frame);
    var dt = this.lastT == null ? 1 / 60 : Math.min(0.25, Math.max(0, (now - this.lastT) / 1000));
    this.lastT = now;
    if (document.hidden) return;
    if (!this.root.isConnected) return;
    if (this.running && !this.paused) this.read(dt);
    else if (!this.running) this.demo();
    if (!this.paused) {
      this.findPeaks();
      this.trackClear(dt);
      this.pushColumn();
    }
    this.draw();
    this.sinceReadout = (this.sinceReadout || 0) + dt;
    if (this.sinceReadout >= READOUT_EVERY || this.selected !== this.shownSel) {
      this.sinceReadout = 0;
      this.shownSel = this.selected;
      this.readouts();
    }
  };

  Spectrum.prototype.pushColumn = function () {
    if (this.view !== 'spectrogram' && !this.running) return;
    var s = this.spec, sctx = s.getContext('2d');
    var w = s.width, h = s.height;
    sctx.drawImage(s, -1, 0);
    var col = this.specCol.data, p = this.layout(), df = this.fs / FFT;
    var a = Math.log(F_MIN), b = Math.log(this.fMax());
    for (var row = 0; row < h; row++) {
      // Row 0 is the top: the highest frequency.
      var f0 = Math.exp(a + (1 - (row + 1) / h) * (b - a));
      var f1 = Math.exp(a + (1 - row / h) * (b - a));
      var k0 = Math.max(1, Math.floor(f0 / df)), k1 = Math.max(k0, Math.ceil(f1 / df));
      var m = -200;
      for (var k = k0; k <= k1 && k < this.bins; k++) if (this.db[k] > m) m = this.db[k];
      var t = (m - (DB_MIN + 10)) / (DB_MAX - DB_MIN - 10);
      var i = Math.max(0, Math.min(255, Math.round(t * 255)));
      col[row * 4] = LUT[i * 3];
      col[row * 4 + 1] = LUT[i * 3 + 1];
      col[row * 4 + 2] = LUT[i * 3 + 2];
      col[row * 4 + 3] = 255;
    }
    sctx.putImageData(this.specCol, w - 1, 0);
  };

  var GRID_HZ = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  var GRID_LABEL = ['20', '50', '100', '200', '500', '1k', '2k', '5k', '10k', '20k'];

  Spectrum.prototype.draw = function () {
    var c = this.ctx, dpr = this.dpr, p = this.layout();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, this.cssW, this.cssH);
    c.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    c.textBaseline = 'middle';

    if (this.view === 'spectrogram') {
      c.imageSmoothingEnabled = false;
      c.drawImage(this.spec, p.x, p.y, p.w, p.h);
    } else {
      c.fillStyle = '#fbfcfb';
      c.fillRect(p.x, p.y, p.w, p.h);
    }

    // Grid and axes.
    c.strokeStyle = '#e3e8e5';
    c.lineWidth = 1;
    c.fillStyle = '#5c6962';
    if (this.view === 'spectrum') {
      c.textAlign = 'center';
      for (var i = 0; i < GRID_HZ.length; i++) {
        var f = GRID_HZ[i];
        if (f > this.fMax() * 1.001) continue;
        var x = Math.round(this.xOf(f, p)) + 0.5;
        c.beginPath(); c.moveTo(x, p.y); c.lineTo(x, p.y + p.h); c.stroke();
        c.fillText(GRID_LABEL[i], x, p.y + p.h + 13);
      }
      c.textAlign = 'right';
      for (var d = DB_MIN + 10; d <= DB_MAX; d += 20) {
        var y = Math.round(this.yOf(d, p)) + 0.5;
        c.beginPath(); c.moveTo(p.x, y); c.lineTo(p.x + p.w, y); c.stroke();
        c.fillText(String(d), p.x - 6, y);
      }
      c.save();
      c.translate(10, p.y + p.h / 2);
      c.rotate(-Math.PI / 2);
      c.textAlign = 'center';
      c.fillText('dBFS', 0, 0);
      c.restore();
      this.drawTrace(p);
    } else {
      c.textAlign = 'right';
      c.strokeStyle = 'rgba(18,26,22,.12)';
      for (var j = 0; j < GRID_HZ.length; j++) {
        var fj = GRID_HZ[j];
        if (fj > this.fMax() * 1.001) continue;
        var yj = Math.round(this.yOfHz(fj, p)) + 0.5;
        c.beginPath(); c.moveTo(p.x, yj); c.lineTo(p.x + p.w, yj); c.stroke();
        c.fillText(GRID_LABEL[j], p.x - 6, Math.min(Math.max(yj, p.y + 5), p.y + p.h - 5));
      }
      c.fillText(TEXT.now, p.x + p.w, p.y + p.h + 13);
      c.textAlign = 'left';
      c.fillText(TEXT.time, p.x, p.y + p.h + 13);
      c.save();
      c.translate(10, p.y + p.h / 2);
      c.rotate(-Math.PI / 2);
      c.textAlign = 'center';
      c.fillText('Hz', 0, 0);
      c.restore();
      this.drawSpectrogramMarks(p);
    }
    this.drawCursor(p);
  };

  Spectrum.prototype.drawTrace = function (p) {
    var c = this.ctx, db = this.db, n = this.bins, df = this.fs / FFT;
    // One value per CSS pixel column: the loudest bin under it.
    var path = new Path2D(), started = false;
    var cols = Math.ceil(p.w);
    var last = -1;
    for (var px = 0; px <= cols; px++) {
      var fa = this.hzOf(p.x + px - 0.5, p), fb = this.hzOf(p.x + px + 0.5, p);
      var ka = fa / df, kb = fb / df;
      var v;
      if (kb - ka < 1) {
        // Below one bin a pixel: interpolate between bins.
        var kf = (fa + fb) / 2 / df, k0 = Math.floor(kf), t = kf - k0;
        if (k0 < 1 || k0 + 1 >= n) continue;
        v = db[k0] + (db[k0 + 1] - db[k0]) * t;
      } else {
        v = -300;
        for (var k = Math.max(1, Math.floor(ka)); k <= Math.ceil(kb) && k < n; k++) if (db[k] > v) v = db[k];
      }
      var y = this.yOf(v, p);
      if (!started) { path.moveTo(p.x + px, y); started = true; } else path.lineTo(p.x + px, y);
      last = px;
    }
    if (!started) return;
    var fill = new Path2D(path);
    fill.lineTo(p.x + last, p.y + p.h);
    fill.lineTo(p.x, p.y + p.h);
    fill.closePath();
    var g = c.createLinearGradient(0, p.y, 0, p.y + p.h);
    g.addColorStop(0, 'rgba(52,199,89,.34)');
    g.addColorStop(1, 'rgba(52,199,89,.10)');
    c.fillStyle = g;
    c.fill(fill);
    c.strokeStyle = '#1f9d4d';
    c.lineWidth = 1.5;
    c.lineJoin = 'round';
    c.stroke(path);

    // Peak markers; the loudest labelled.
    for (var i = 0; i < this.peaks.length; i++) {
      var pk = this.peaks[i];
      var x = this.xOf(pk.hz, p), y2 = this.yOf(pk.db, p);
      c.beginPath();
      c.arc(x, y2, i === 0 ? 4.5 : 3.5, 0, Math.PI * 2);
      c.fillStyle = i === 0 ? '#0a62c4' : '#f08c00';
      c.fill();
    }
    if (this.clearPeak) {
      var top = this.clearPeak, nt = noteOf(top.hz, this.a4);
      var lx = this.xOf(top.hz, p), ly = this.yOf(top.db, p) - 14;
      c.textAlign = lx > p.x + p.w - 90 ? 'right' : 'center';
      c.fillStyle = '#121a16';
      c.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      c.fillText(fmtHz(top.hz) + '  ' + nt.name, lx, Math.max(p.y + 8, ly));
    }
  };

  Spectrum.prototype.drawSpectrogramMarks = function (p) {
    // The loudest peak: a small mark at the right edge, at its frequency.
    if (!this.clearPeak) return;
    var c = this.ctx, pk = this.clearPeak;
    var y = this.yOfHz(pk.hz, p), x = p.x + p.w;
    c.fillStyle = '#121a16';
    c.beginPath();
    c.moveTo(x + 1, y); c.lineTo(x + 7, y - 4); c.lineTo(x + 7, y + 4);
    c.fill();
  };

  Spectrum.prototype.drawCursor = function (p) {
    var c = this.ctx, cur = this.cursor;
    var hz = null;
    if (this.selected) hz = this.selected.hz;
    var sg = this.view === 'spectrogram';
    if (cur && cur.x >= p.x && cur.x <= p.x + p.w && cur.y >= p.y && cur.y <= p.y + p.h) {
      hz = sg ? this.hzOfY(cur.y, p) : this.hzOf(cur.x, p);
    }
    if (hz == null) return;
    var nt = noteOf(hz, this.a4);
    var label = fmtHz(hz) + '  ' + nt.name + ' ' + fmtCents(nt.cents);
    c.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    var w = c.measureText(label).width + 14;
    c.strokeStyle = '#0a62c4';
    c.lineWidth = 1;
    var bx, by;
    if (sg) {
      var y = Math.round(this.yOfHz(hz, p)) + 0.5;
      c.beginPath(); c.moveTo(p.x, y); c.lineTo(p.x + p.w, y); c.stroke();
      bx = p.x + 8;
      by = Math.min(Math.max(y - 24, p.y + 2), p.y + p.h - 22);
    } else {
      var x = Math.round(this.xOf(hz, p)) + 0.5;
      c.beginPath(); c.moveTo(x, p.y); c.lineTo(x, p.y + p.h); c.stroke();
      bx = Math.min(Math.max(x - w / 2, p.x), p.x + p.w - w);
      by = p.y + p.h - 26;
    }
    c.fillStyle = '#0a62c4';
    roundRect(c, bx, by, w, 20, 6);
    c.fill();
    c.fillStyle = '#fff';
    c.textAlign = 'center';
    c.fillText(label, bx + w / 2, by + 10);
  };

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  Spectrum.prototype.readouts = function () {
    var o = this.out;
    if (o.level) o.level.textContent = isFinite(this.levelDb) ? fixed(Math.max(-120, this.levelDb), 1) : '–';
    var pk = this.selected ? { hz: this.selected.hz } : this.clearPeak;
    if (pk) {
      var nt = noteOf(pk.hz, this.a4);
      if (o.peak) o.peak.textContent = fmtHz(pk.hz);
      if (o.note) o.note.textContent = nt.name + ' ' + fmtCents(nt.cents);
    } else {
      if (o.peak) o.peak.textContent = '–';
      if (o.note) o.note.textContent = '–';
    }
  };

  function init() {
    var roots = document.querySelectorAll('[data-rs-root]');
    Array.prototype.forEach.call(roots, function (r) { r.__rs = new Spectrum(r); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
