/*
 * Sticker drawer engine. Turns an image into brush and eraser strokes for the HeyTea custom sticker
 * canvas, scores how close a drawing comes to the image, searches for the settings that come closest,
 * and writes the ADB shell script that draws it on the phone.
 * Ported from the standalone HeyTea Sticker Drawer tool: the stroke planners are unchanged, but every
 * function takes a settings object (P) instead of reading the page, so it runs in a worker as well.
 * Works in a page (window.StickerEngine), in a worker (self.StickerEngine) and in Node
 * (require('./engine.js').StickerEngine, used by the command-line tool in cli/).
 */
(function (root) {
  'use strict';

  /* ---------- settings ---------- */

  var DEFAULTS = {
    mode: 'z', br: 0, co: 0, gm: 100, sm: 0, thr: 140, dth: 240, gap: 2, gap2: 2, auto: true,
    cross: true, era: false, trim: false, tile: false, guard: false, sen: 60, hl: 200,
    esz: 8, tw: 3, tn: 4, ps: 4, lc: 50, res: 150, min: 1, pen: 6, inv: false,
    shape: 'rect', fit: 'cover', rw: 880, rh: 880
  };

  // style id, name, one line, and which controls matter for it
  var STYLES = [
    { id: 'z', name: 'Pixel sweep', blurb: 'Brush passes build tone, eraser passes carve detail back out. Closest to photos.', keys: ['tn', 'ps'] },
    { id: 'w', name: 'Pixel sweep, two-tone', blurb: 'The same sweep, but every pixel is either ink or paper.', keys: ['thr', 'tn', 'ps'] },
    { id: 'x', name: 'Pixel dabs', blurb: 'One brush pass of dithered dabs. Fast, a little grainy.', keys: [] },
    { id: 'y', name: 'Pixel dabs, two-tone', blurb: 'Brush dabs wherever the image is darker than the cutoff.', keys: ['thr'] },
    { id: 'h', name: 'Scanlines', blurb: 'Horizontal lines, closer together in dark areas.', keys: ['thr', 'cross', 'era', 'hl'] },
    { id: 'b', name: 'Outline and scanlines', blurb: 'Traced edges on top of scanline shading.', keys: ['thr', 'sen', 'cross', 'era', 'hl'] },
    { id: 'e', name: 'Outline', blurb: 'Only the traced edges, like a line drawing.', keys: ['sen'] },
    { id: 'c', name: 'Wavy lines', blurb: 'Scanlines that wobble harder where it is darker.', keys: ['thr', 'era', 'hl'] },
    { id: 'd', name: 'Halftone dots', blurb: 'Spiral dots that grow with darkness, like print.', keys: ['dth'] },
    { id: 'p', name: 'Painterly', blurb: 'Short brush strokes that follow the shapes.', keys: [] },
    { id: 'l', name: 'Layered', blurb: 'Brush strokes and dots, then eraser strokes for highlights.', keys: ['hl'] },
    { id: 'm', name: 'Combo', blurb: 'Halftone, scanlines, outlines and eraser together.', keys: ['thr', 'dth', 'sen'] }
  ];
  function isPixel(mode) { return 'xyzw'.indexOf(mode) >= 0; }

  function copy(P) { var o = {}; for (var k in P) o[k] = P[k]; return o; }
  function withDefaults(P) { var o = copy(DEFAULTS); for (var k in P) if (P[k] !== undefined) o[k] = P[k]; return o; }

  function grid(P) {
    var rw = P.rw || 1, rh = P.rh || 1;
    if (isPixel(P.mode)) {
      // three cells per brush width, at most 600 cells on the long side; both sides scale together, so cells
      // stay square on a tall canvas too
      var cell = Math.max(P.pen / 3, Math.max(rw, rh) / 600);
      return { W: Math.max(8, Math.round(rw / cell)), H: Math.max(8, Math.round(rh / cell)) };
    }
    return rw >= rh ? { W: P.res, H: Math.max(8, Math.round(P.res * rh / rw)) } : { W: Math.max(8, Math.round(P.res * rw / rh)), H: P.res };
  }
  // a physical size (phone px) in grid cells
  function px(P, W, v) { return v * W / (P.rw || 1); }

  /* ---------- image ---------- */

  // luminance 0..255 of the image fitted into W x H on white paper
  function luminance(img, W, H, fit, makeCanvas) {
    var c = makeCanvas(W, H), x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
    var iw = img.width, ih = img.height, s = fit === 'cover' ? Math.max(W / iw, H / ih) : Math.min(W / iw, H / ih);
    x.imageSmoothingQuality = 'high';
    x.drawImage(img, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
    var d = x.getImageData(0, 0, W, H).data, g = new Float32Array(W * H);
    for (var i = 0; i < W * H; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    return g;
  }
  function blur3(g, W, H, n) {
    while (n-- > 0) {
      var o = new Float32Array(g.length);
      for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
        var s = 0, k = 0;
        for (var j = -1; j < 2; j++) for (var i = -1; i < 2; i++) {
          var X = x + i, Y = y + j;
          if (X >= 0 && Y >= 0 && X < W && Y < H) { s += g[Y * W + X]; k++; }
        }
        o[y * W + x] = s / k;
      }
      g = o;
    }
    return g;
  }
  /*
   * CLAHE: contrast-limited adaptive histogram equalization. The picture is split into n x n regions; each
   * gets a tone curve that spreads its own tones over the full range (with the histogram clipped at `clip`
   * times the average, so flat areas don't turn into noise), and pixels blend the curves of the four
   * nearest regions. A uniformly dark face gets light-to-dark range of its own, so eyes, nose and mouth
   * separate from the skin instead of all falling under one cut-off.
   */
  function clahe(g, W, H, n, clip) {
    var tw = W / n, th = H / n, maps = [], tx, ty, x, y, i, k;
    for (ty = 0; ty < n; ty++) for (tx = 0; tx < n; tx++) {
      var hist = new Float32Array(256), x0 = Math.floor(tx * tw), x1 = Math.floor((tx + 1) * tw), y0 = Math.floor(ty * th), y1 = Math.floor((ty + 1) * th), cnt = 0;
      for (y = y0; y < y1; y++) for (x = x0; x < x1; x++) { hist[Math.max(0, Math.min(255, Math.round(g[y * W + x])))]++; cnt++; }
      var limit = Math.max(1, clip * cnt / 256), excess = 0;
      for (k = 0; k < 256; k++) if (hist[k] > limit) { excess += hist[k] - limit; hist[k] = limit; }
      var add = excess / 256, map = new Float32Array(256), c = 0;
      for (k = 0; k < 256; k++) { c += hist[k] + add; map[k] = 255 * c / (cnt || 1); }
      maps.push(map);
    }
    var out = new Float32Array(W * H);
    for (y = 0; y < H; y++) {
      var fy = (y + 0.5) / th - 0.5, y0i = Math.max(0, Math.min(n - 1, Math.floor(fy))), y1i = Math.min(n - 1, y0i + 1), wy = Math.max(0, Math.min(1, fy - y0i));
      for (x = 0; x < W; x++) {
        var fx = (x + 0.5) / tw - 0.5, x0i = Math.max(0, Math.min(n - 1, Math.floor(fx))), x1i = Math.min(n - 1, x0i + 1), wx = Math.max(0, Math.min(1, fx - x0i));
        i = Math.max(0, Math.min(255, Math.round(g[y * W + x])));
        var a = maps[y0i * n + x0i][i] * (1 - wx) + maps[y0i * n + x1i][i] * wx, b = maps[y1i * n + x0i][i] * (1 - wx) + maps[y1i * n + x1i][i] * wx;
        out[y * W + x] = a * (1 - wy) + b * wy;
      }
    }
    return out;
  }
  function inCircle(x, y, W, H) { var u = (x + 0.5 - W / 2) / (W / 2), v = (y + 0.5 - H / 2) / (H / 2); return u * u + v * v <= 1; }
  // smoothing, local contrast, brightness, contrast, midtones, invert and the circle mask
  function adjust(base, W, H, P) {
    var g = blur3(base, W, H, P.sm | 0), out = new Float32Array(W * H);
    // local contrast: push each pixel away from its neighbourhood average (radius ~1/30 of the picture),
    // so faint shading, like a nose or cheek on light skin, survives being drawn in black and white
    var lc = (P.lc || 0) / 100;
    if (lc > 0) {
      // regional tone first (CLAHE), so a dark face or a pale sky gets its own full range...
      var eq = clahe(g, W, H, 8, 2.5), e = new Float32Array(W * H), j;
      for (j = 0; j < W * H; j++) e[j] = g[j] + (eq[j] - g[j]) * lc;
      // ...then fine detail
      var avg = boxBlur(e, W, H, Math.max(2, Math.round(Math.max(W, H) / 60)));
      for (j = 0; j < W * H; j++) e[j] = Math.max(0, Math.min(255, e[j] + lc * (e[j] - avg[j])));
      g = e;
    }
    var b = P.br * 2.55, ct = P.co * 2.55, f = 259 * (ct + 255) / (255 * (259 - ct)), gm = P.gm / 100, circ = P.shape === 'circle';
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
      var i = y * W + x, v = 255 * Math.pow(Math.max(0, g[i]) / 255, 1 / gm);
      v = (v - 128) * f + 128 + b;
      v = Math.max(0, Math.min(255, v));
      if (P.inv) v = 255 - v;
      if (circ && !inCircle(x, y, W, H)) v = 255;
      out[i] = v;
    }
    return out;
  }

  /* ---------- stroke planners (from the original tool) ---------- */

  function rdp(p, e) {
    if (p.length < 3) return p;
    var mx = 0, k = 0, a = p[0], b = p[p.length - 1], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    for (var i = 1; i < p.length - 1; i++) { var d = Math.abs(dy * (p[i][0] - a[0]) - dx * (p[i][1] - a[1])) / L; if (d > mx) { mx = d; k = i; } }
    return mx <= e ? [a, b] : rdp(p.slice(0, k + 1), e).slice(0, -1).concat(rdp(p.slice(k), e));
  }
  function tag(p, ty, er, dot) { p.ty = ty; if (er) p.er = 1; if (dot) p.dot = 1; return p; }

  function hatch(g, W, H, t0, gap, minL, cross, g2, cf) {
    cf = cf === undefined ? 0.55 : cf;
    var out = [];
    function pass(t, v, gp) {
      var n = v ? W : H, m = v ? H : W;
      function av(k, a) { var s = 0, c = 0; for (var q = 0; q < gp && a + q < n; q++) { s += g[v ? k * W + a + q : (a + q) * W + k]; c++; } return s / c; }
      for (var a = 0, r = 0; a < n; a += gp, r++) {
        var s = -1;
        for (var k = 0; k <= m; k++) {
          var dk = k < m && av(k, a) < t;
          if (dk && s < 0) s = k;
          if (!dk && s >= 0) {
            var e = k - 1;
            if (e - s + 1 >= minL) {
              var c = a + (gp - 1) / 2, p = v ? [[c, s], [c, e]] : [[s, c], [e, c]];
              tag(p, 's'); if (r % 2) p.reverse(); out.push(p);
            }
            s = -1;
          }
        }
      }
    }
    pass(t0, 0, gap);
    if (cross) pass(t0 * cf, 1, g2);
    return out;
  }
  function order(s) {
    if (s.length > 4000) return s;
    var out = [], r = s.slice(), c = [0, 0];
    while (r.length) {
      var bi = 0, bd = 1e12, rv = false;
      for (var i = 0; i < r.length; i++) {
        var p = r[i], a = p[0], b = p[p.length - 1];
        var d1 = (a[0] - c[0]) * (a[0] - c[0]) + (a[1] - c[1]) * (a[1] - c[1]), d2 = (b[0] - c[0]) * (b[0] - c[0]) + (b[1] - c[1]) * (b[1] - c[1]);
        if (d1 < bd) { bd = d1; bi = i; rv = false; }
        if (d2 < bd) { bd = d2; bi = i; rv = true; }
      }
      var q = r.splice(bi, 1)[0];
      if (rv) q.reverse();
      out.push(q); c = q[q.length - 1];
    }
    return out;
  }
  function edges(g, W, H, sens, minL) {
    var m = new Float32Array(W * H), e = new Uint8Array(W * H), t = 400 * (1 - sens / 100) + 25, x, y, i;
    for (y = 1; y < H - 1; y++) for (x = 1; x < W - 1; x++) {
      i = y * W + x;
      var gx = -g[i - W - 1] - 2 * g[i - 1] - g[i + W - 1] + g[i - W + 1] + 2 * g[i + 1] + g[i + W + 1];
      var gy = -g[i - W - 1] - 2 * g[i - W] - g[i - W + 1] + g[i + W - 1] + 2 * g[i + W] + g[i + W + 1];
      m[i] = Math.hypot(gx, gy);
    }
    for (y = 1; y < H - 1; y++) for (x = 1; x < W - 1; x++) {
      i = y * W + x; var v = m[i];
      if (v > t && ((v > m[i - 1] && v >= m[i + 1]) || (v > m[i - W] && v >= m[i + W]))) e[i] = 1;
    }
    var vis = new Uint8Array(W * H), NB = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]], paths = [];
    function walk(x, y, p, fr) {
      for (;;) {
        var nx = -1, ny = 0;
        for (var k = 0; k < NB.length; k++) {
          var X = x + NB[k][0], Y = y + NB[k][1];
          if (X >= 0 && Y >= 0 && X < W && Y < H && e[Y * W + X] && !vis[Y * W + X]) { nx = X; ny = Y; break; }
        }
        if (nx < 0) break;
        x = nx; y = ny; vis[y * W + x] = 1;
        if (fr) p.unshift([x, y]); else p.push([x, y]);
      }
    }
    for (i = 0; i < W * H; i++) {
      if (!e[i] || vis[i]) continue;
      var px0 = i % W, py0 = (i / W) | 0, p = [[px0, py0]];
      vis[i] = 1; walk(px0, py0, p, 0); walk(px0, py0, p, 1);
      if (p.length >= minL) paths.push(tag(rdp(p, 0.7), 'o'));
    }
    return order(paths);
  }
  function curves(g, W, H, t0, gap, minL) {
    var out = [];
    for (var a = gap / 2, r = 0; a < H; a += gap, r++) {
      var p = [], ph = 0, row = Math.min(H - 1, Math.round(a));
      var flush = function () { if (p.length >= minL) { p = tag(rdp(p, 0.25), 's'); if (r % 2) p.reverse(); out.push(p); } p = []; };
      for (var x = 0; x < W; x++) {
        var d = Math.max(0, (t0 - g[row * W + x]) / t0);
        if (d < 0.04) { flush(); continue; }
        ph += 0.3 + d * 1.2;
        p.push([x, a + Math.sin(ph) * d * gap * 0.9]);
      }
      flush();
    }
    return out;
  }
  function dots(g, W, H, S, B, dmin) {
    var out = [], dy = S * 0.866, cov = Math.PI * (B / 2) * (B / 2) / (S * S * 0.866);
    var bay = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(function (v) { return (v + 0.5) / 16; });
    for (var y = S / 2, j = 0; y < H; y += dy, j++) {
      var row = [];
      for (var x = S / 2 + (j % 2) * S / 2, i = 0; x < W; x += S, i++) {
        var v = g[Math.min(H - 1, Math.round(y)) * W + Math.min(W - 1, Math.round(x))], d = (255 - v) / 255;
        if (d < dmin) continue;
        var R = S * 0.55 * Math.sqrt(d), p;
        if (R <= B * 0.6) {
          if (d / cov <= bay[(j % 4) * 4 + i % 4]) continue;
          p = [[x, y], [x + 0.01, y]];
        } else {
          var a = 0, r = R - B / 2;
          p = [[x + r, y]];
          while (r > B * 0.3) {
            var da = Math.min(1, B * 0.9 / Math.max(r, B * 0.5));
            a += da; r -= B * 0.8 * da / 6.283;
            p.push([x + Math.cos(a) * r, y + Math.sin(a) * r]);
          }
          p.push([x, y]);
        }
        row.push(tag(p, 'd', 0, 1));
      }
      if (j % 2) row.reverse();
      for (var q = 0; q < row.length; q++) out.push(row[q]);
    }
    return out;
  }
  function brush(g, W, H, S, L, ang, off, ok, er) {
    var out = [];
    function cl(v, m) { return Math.max(0, Math.min(m - 1, v)); }
    for (var y = S / 2 + off, j = 0; y < H; y += S, j++) {
      var row = [];
      for (var x = S / 2 + off + (j % 2) * S / 2; x < W; x += S) {
        var xi = cl(Math.round(x), W), yi = cl(Math.round(y), H);
        if (!ok(g[yi * W + xi])) continue;
        var gx = g[yi * W + cl(xi + 1, W)] - g[yi * W + cl(xi - 1, W)], gy = g[cl(yi + 1, H) * W + xi] - g[cl(yi - 1, H) * W + xi];
        var t = (Math.hypot(gx, gy) > 12 ? Math.atan2(gy, gx) + Math.PI / 2 : Math.PI / 4) + ang;
        var c = Math.cos(t), s = Math.sin(t), h = L / 2, bd = L * 0.12;
        var p = [[cl(x - c * h, W), cl(y - s * h, H)], [cl(x - s * bd, W), cl(y + c * bd, H)], [cl(x + c * h, W), cl(y + s * h, H)]];
        row.push(tag(p, er ? 'e' : 'b', er));
      }
      if (j % 2) row.reverse();
      for (var q = 0; q < row.length; q++) out.push(row[q]);
    }
    return out;
  }
  function clipSeg(a, b, xm, ym) {
    var t0 = 0, t1 = 1, dx = b[0] - a[0], dy = b[1] - a[1], pq = [[-dx, a[0] - xm], [-dy, a[1] - ym]];
    for (var i = 0; i < 2; i++) {
      var p = pq[i][0], q = pq[i][1];
      if (p === 0) { if (q < 0) return null; }
      else { var r = q / p; if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; } }
    }
    return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
  }
  function clipPoly(p, xm, ym) {
    var out = [], cur = null;
    for (var i = 1; i < p.length; i++) {
      var s = clipSeg(p[i - 1], p[i], xm, ym);
      if (!s) { cur = null; continue; }
      var l = cur && cur[cur.length - 1];
      if (l && Math.hypot(l[0] - s[0][0], l[1] - s[0][1]) < 1e-6) cur.push(s[1]);
      else { cur = [s[0], s[1]]; cur.er = p.er; cur.ty = p.ty; out.push(cur); }
    }
    return out;
  }
  function splitTiles(ss, W, H, n) {
    var tw = W / n, th = H / n, out = [];
    function cl(v) { return Math.min(n - 1, Math.max(0, v)); }
    function tile(x, y) { return cl(Math.floor(y / th)) * n + cl(Math.floor(x / tw)); }
    ss.forEach(function (p) {
      var cur = null, ck = -1;
      for (var i = 1; i < p.length; i++) {
        var a = p[i - 1], b = p[i], ts = [0, 1];
        for (var k = 1; k < n; k++) {
          [[a[0], b[0] - a[0], tw], [a[1], b[1] - a[1], th]].forEach(function (q) {
            if (q[1] !== 0) { var t = (k * q[2] - q[0]) / q[1]; if (t > 0 && t < 1) ts.push(t); }
          });
        }
        ts.sort(function (u, v) { return u - v; });
        for (var m = 1; m < ts.length; m++) {
          var t0 = ts[m - 1], t1 = ts[m];
          if (t1 - t0 < 1e-9) continue;
          var s = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0], e = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
          var kk = tile((s[0] + e[0]) / 2, (s[1] + e[1]) / 2);
          if (cur && kk === ck) cur.push(e);
          else { cur = [s, e]; cur.er = p.er; cur.ty = p.ty; cur.dot = p.dot; cur.k = kk; ck = kk; out.push(cur); }
        }
      }
    });
    return out;
  }
  function tileSweep(ss, W, H, n, E, guard) {
    var T = [], out = [], k;
    for (k = 0; k < n * n; k++) T.push([]);
    splitTiles(ss, W, H, n).forEach(function (p) { T[p.k].push(p); });
    T.forEach(function (L, k2) {
      var r = (k2 / n) | 0, c = k2 % n, xm = c ? c * W / n + E / 2 : -1e9, ym = r ? r * H / n + E / 2 : -1e9;
      L.forEach(function (p) { if (guard && p.er) out.push.apply(out, clipPoly(p, xm, ym)); else out.push(p); });
    });
    return out;
  }
  function minF(g, W, H, r) {
    var t = new Float32Array(W * H), o = new Float32Array(W * H), x, y, k, m;
    for (y = 0; y < H; y++) for (x = 0; x < W; x++) { m = 255; for (k = Math.max(0, x - r); k <= Math.min(W - 1, x + r); k++) m = Math.min(m, g[y * W + k]); t[y * W + x] = m; }
    for (y = 0; y < H; y++) for (x = 0; x < W; x++) { m = 255; for (k = Math.max(0, y - r); k <= Math.min(H - 1, y + r); k++) m = Math.min(m, t[k * W + x]); o[y * W + x] = m; }
    return o;
  }
  function thin(ss, g, W, H, Pn, E, Tw, lt) {
    var out = [], mn = minF(g, W, H, Math.ceil(E / 2));
    function inb(x, y) { return x >= 0 && y >= 0 && x < W && y < H; }
    function at(x, y) { return inb(Math.round(x), Math.round(y)) ? g[Math.round(y) * W + Math.round(x)] : 255; }
    function ok(x, y) { return !inb(Math.round(x), Math.round(y)) || mn[Math.round(y) * W + Math.round(x)] >= lt; }
    ss.forEach(function (p) {
      if (p.er || p.dot || p.length < 2) return;
      var pts = [];
      for (var i = 1; i < p.length; i++) {
        var a = p[i - 1], b = p[i], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])));
        for (var k = i === 1 ? 0 : 1; k <= n; k++) pts.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
      }
      [1, -1].forEach(function (sd) {
        var cur = null;
        for (var i2 = 0; i2 < pts.length; i2++) {
          var a2 = pts[Math.max(0, i2 - 2)], b2 = pts[Math.min(pts.length - 1, i2 + 2)], dx = b2[0] - a2[0], dy = b2[1] - a2[1];
          var L = Math.hypot(dx, dy) || 1, nx = -sd * dy / L, ny = sd * dx / L, q = pts[i2], hw = 0;
          while (hw < Pn / 2 && at(q[0] + nx * hw, q[1] + ny * hw) < lt) hw += 0.5;
          hw = Math.max(hw, Tw / 2);
          var ex = q[0] + nx * (hw + E / 2), ey = q[1] + ny * (hw + E / 2);
          if (hw >= Pn / 2 - 0.2 || !ok(ex, ey)) { cur = null; continue; }
          if (!cur) { cur = []; out.push(cur); }
          cur.push([ex, ey]);
        }
      });
    });
    return out.filter(function (q) { return q.length > 1; }).map(function (q) { return tag(rdp(q, 0.35), 'e', 1); });
  }
  function kern(d) {
    var r = d / 2, n = Math.ceil(r), K = [], ss = 4;
    for (var dy = -n; dy <= n; dy++) for (var dx = -n; dx <= n; dx++) {
      var c = 0;
      for (var a = 0; a < ss; a++) for (var b = 0; b < ss; b++) {
        var x = dx - 0.5 + (a + 0.5) / ss, y = dy - 0.5 + (b + 0.5) / ss;
        if (x * x + y * y <= r * r) c++;
      }
      c /= ss * ss;
      if (c > 0) K.push([dx, dy, c]);
    }
    return K;
  }
  function errF(t, c) { var e = t - c; return e > 0 ? 1.5 * e * e : e * e; }
  function target(g, dith, thr) {
    var T = new Float32Array(g.length);
    for (var i = 0; i < g.length; i++) T[i] = dith ? (255 - g[i]) / 255 : (g[i] < thr ? 1 : 0);
    return T;
  }
  // Brush + eraser sweep, tile by tile. The canvas is split into nt x nt tiles, drawn from the top left to
  // the bottom right; each tile gets all of its brush and eraser passes before the next one starts. Every
  // stroke stays inside its own tile, so a finished tile is never drawn over and no tile inherits stray ink
  // it can't erase. nt = 1 is one tile.
  function sweep(g, W, H, dith, thr, B, E, nt, ps, Tin, covIn) {
    var T = Tin || target(g, dith, thr), cov = covIn ? Float32Array.from(covIn) : new Float32Array(W * H), Kp = kern(B), Ke = kern(Math.max(E, 0.5)), out = [];
    var rad = Math.ceil(Math.max(B, E) / 2);
    // a tile must be wide enough to hold strokes that stay clear of its finished neighbours
    var n = Math.max(1, Math.min(nt || 1, Math.floor(Math.min(W, H) / (2 * rad + 2))));
    var xs = [], ys = [], i;
    for (i = 0; i <= n; i++) { xs.push(Math.round(i * W / n)); ys.push(Math.round(i * H / n)); }
    function tryAt(x, y, K, er, lim) {
      var d = 0, k, X, Y, q, o;
      for (k = 0; k < K.length; k++) {
        X = x + K[k][0]; Y = y + K[k][1];
        if (X >= 0 && X < W && Y >= 0 && Y < H) {
          q = Y * W + X; o = cov[q];
          d += errF(T[q], er ? o * (1 - K[k][2]) : 1 - (1 - o) * (1 - K[k][2])) - errF(T[q], o);
        }
      }
      if (d >= lim) return false;
      for (k = 0; k < K.length; k++) {
        X = x + K[k][0]; Y = y + K[k][1];
        if (X >= 0 && X < W && Y >= 0 && Y < H) { q = Y * W + X; o = cov[q]; cov[q] = er ? o * (1 - K[k][2]) : 1 - (1 - o) * (1 - K[k][2]); }
      }
      return true;
    }
    for (var ty = 0; ty < n; ty++) for (var tx = 0; tx < n; tx++) {
      var tile = ty * n + tx;
      var ch = 0;
      for (var pp = 0; pp < (ps || 12) * 2; pp++) {
        var er = pp % 2, K = er ? Ke : Kp, lim = er ? -0.15 / (1 + (pp >> 1)) : 0;
        // keep each tool's tip just inside this tile: the brush can still ink the tile's edge rows and
        // columns, so dark areas have no seam, but nothing reaches a neighbouring tile
        var lb = Math.ceil((er ? Math.max(E, 0.5) : B) / 2 - 0.5);
        var x0 = xs[tx] + (tx ? lb : 0), x1 = xs[tx + 1] - (tx < n - 1 ? lb : 0), y0 = ys[ty] + (ty ? lb : 0), y1 = ys[ty + 1] - (ty < n - 1 ? lb : 0);
        for (var y = y0; y < y1; y++) {
          var row = [], s = -1;
          for (var x = x0; x <= x1; x++) {
            var on = x < x1 && tryAt(x, y, K, er, lim);
            if (on) ch++;
            if (on && s < 0) s = x;
            if (!on && s >= 0) {
              var p = [[s, y], [s === x - 1 ? s + 0.01 : x - 1, y]];
              tag(p, er ? 'e' : 's', er); p.band = tile; p.pass = pp >> 1;
              row.push(p); s = -1;
            }
          }
          if (y % 2) { row.reverse(); row.forEach(function (r2) { r2.reverse(); }); }
          for (i = 0; i < row.length; i++) out.push(row[i]);
        }
        if (pp % 2) { if (!ch) break; ch = 0; }
      }
    }
    out.tiles = n;
    out.cov = cov;
    return out;
  }
  /*
   * Vertical touch-up after a horizontal sweep drawn with one swipe per line ('ws'), as the old web page's
   * drawings went: rows top to bottom, then columns left to right. A swipe stops 20-40 screen px short of its
   * end (measured: 12 px on an 80 px line, about 30 on 280, 25-48 on 680), so the rows are re-drawn here with
   * that shortfall, and a sweep over the columns (the picture transposed) fills the gaps and erases what is
   * left over, starting from that coverage.
   */
  function vfix(g, W, H, dith, thr, B, E, rows, P, ps) {
    var T = target(g, dith, thr), cov = new Float32Array(W * H), Kp = kern(B), Ke = kern(Math.max(E, 0.5)), k, q;
    function stamp(x, y, K, er) {
      for (k = 0; k < K.length; k++) {
        var X = x + K[k][0], Y = y + K[k][1];
        if (X >= 0 && X < W && Y >= 0 && Y < H) { q = Y * W + X; cov[q] = er ? cov[q] * (1 - K[k][2]) : 1 - (1 - cov[q]) * (1 - K[k][2]); }
      }
    }
    rows.forEach(function (p) {
      var a = p[0], b = p[p.length - 1], y = Math.round(a[1]), len = Math.abs(b[0] - a[0]), dir = b[0] >= a[0] ? 1 : -1;
      var lenS = len * (P.rw || W) / W, short = len < 0.5 ? 0 : px(P, W, Math.min(35, 0.15 * lenS + 5));
      var end = a[0] + dir * Math.max(0, len - short), K = p.er ? Ke : Kp;
      for (var x = a[0]; dir > 0 ? x <= end + 1e-9 : x >= end - 1e-9; x += dir) stamp(Math.round(x), y, K, p.er);
    });
    var gT = new Float32Array(W * H), TT = new Float32Array(W * H), cT = new Float32Array(W * H);
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) { var i = y * W + x, j = x * H + y; gT[j] = g[i]; TT[j] = T[i]; cT[j] = cov[i]; }
    return sweep(gT, H, W, dith, thr, B, E, 1, ps, TT, cT).map(function (p) {
      var r = p.map(function (pt) { return [pt[1], pt[0]]; });
      tag(r, p.ty, p.er); r.pass = (p.pass || 0) + 100; r.vert = 1;
      return r;
    });
  }
  /*
   * Put a whole-picture plan into tile order: nt x nt tiles from the top left to the bottom right, each
   * tile drawn completely (brush pass 1, eraser pass 1, brush pass 2, ...) before the next. Runs are cut
   * at tile edges. Planning the picture as a whole keeps the dithering continuous, so there are no seams;
   * only a brush tip's radius can touch the edge of a tile drawn earlier.
   */
  function tileOrder(strokes, W, H, nt) {
    var n = Math.max(1, nt | 0);
    if (n === 1) return strokes;
    var xs = [], ys = [], i;
    for (i = 0; i <= n; i++) { xs.push(i * W / n); ys.push(i * H / n); }
    var buckets = {};
    function put(tile, p) {
      var key = tile * 1000 + (p.pass || 0) * 2 + (p.er ? 1 : 0);
      (buckets[key] = buckets[key] || []).push(p);
    }
    strokes.forEach(function (p) {
      var y = p[0][1], ty = Math.min(n - 1, Math.floor(y / (H / n)));
      var a = Math.min(p[0][0], p[1][0]), b = Math.max(p[0][0], p[1][0]), rev = p[0][0] > p[1][0];
      for (var tx = 0; tx < n; tx++) {
        var lo = Math.max(a, Math.ceil(xs[tx] - 1e-9)), hi = Math.min(b, Math.ceil(xs[tx + 1] - 1e-9) - 1);
        if (b - a < 0.5) { if (a >= xs[tx] - 1e-9 && a < xs[tx + 1]) { lo = a; hi = b; } else continue; }
        if (hi < lo) continue;
        var q = rev ? [[hi, y], [lo === hi ? hi - 0.01 : lo, y]] : [[lo, y], [lo === hi ? lo + 0.01 : hi, y]];
        q.er = p.er; q.ty = p.ty; q.pass = p.pass; q.band = ty * n + tx;
        put(q.band, q);
      }
    });
    var out = [];
    Object.keys(buckets).map(Number).sort(function (u, v) { return u - v; }).forEach(function (k) {
      var list = buckets[k];
      for (i = 0; i < list.length; i++) out.push(list[i]);
    });
    out.tiles = n;
    return out;
  }
  function pixels(g, W, H, dith, thr, B, Tin) {
    var cov = new Float32Array(W * H), K = kern(B), out = [], T = Tin || target(g, dith, thr);
    for (var y = 0; y < H; y++) {
      var row = [], s = -1;
      for (var x = 0; x <= W; x++) {
        var on = false, k, X, Y, q;
        if (x < W) {
          var d = 0;
          for (k = 0; k < K.length; k++) {
            X = x + K[k][0]; Y = y + K[k][1];
            if (X >= 0 && X < W && Y >= 0 && Y < H) { q = Y * W + X; d += errF(T[q], 1 - (1 - cov[q]) * (1 - K[k][2])) - errF(T[q], cov[q]); }
          }
          if (d < 0) {
            on = true;
            for (k = 0; k < K.length; k++) {
              X = x + K[k][0]; Y = y + K[k][1];
              if (X >= 0 && X < W && Y >= 0 && Y < H) { q = Y * W + X; cov[q] = 1 - (1 - cov[q]) * (1 - K[k][2]); }
            }
          }
        }
        if (on && s < 0) s = x;
        if (!on && s >= 0) { row.push(tag([[s, y], [s === x - 1 ? s + 0.01 : x - 1, y]], 's')); s = -1; }
      }
      if (y % 2) { row.reverse(); row.forEach(function (r2) { r2.reverse(); }); }
      for (var i = 0; i < row.length; i++) out.push(row[i]);
    }
    out.cov = cov;
    return out;
  }
  function erase(g, W, H, lo, hi, gap, off, minL, E) {
    var out = [], hh = Math.ceil((E || 0) / 2);
    for (var a = off, r = 0; a < H; a += gap, r++) {
      var row = Math.min(H - 1, Math.round(a)), s = -1;
      for (var k = 0; k <= W; k++) {
        var vn = 999, vx = -1;
        if (k < W) for (var q = Math.max(0, row - hh); q <= Math.min(H - 1, row + hh); q++) { var u = g[q * W + k]; if (u < vn) vn = u; if (u > vx) vx = u; }
        var on = k < W && vx < 250 && (vn >= hi || (r % 2 && vn >= lo));
        if (on && s < 0) s = k;
        if (!on && s >= 0) {
          var e = k - 1, s2 = s > 0 ? s + hh : s, e2 = e < W - 1 ? e - hh : e;
          if (e2 - s2 + 1 >= minL) { var p = tag([[s2, a], [e2, a]], 'e', 1); if (r % 2) p.reverse(); out.push(p); }
          s = -1;
        }
      }
    }
    return out;
  }
  function painter(g, W, H, S, B) {
    var L = Math.max(S * 2.2, B * 3), PI = Math.PI;
    return brush(g, W, H, S, L, 0, 0, function (v) { return v < 235; }, 0)
      .concat(brush(g, W, H, S * 1.4, L, PI / 2, S * 0.4, function (v) { return v < 150; }, 0),
        brush(g, W, H, S * 1.8, L * 0.8, PI / 4, S * 0.2, function (v) { return v < 85; }, 0));
  }
  function layered(g, W, H, S, B, hl) {
    var L = Math.max(S * 2.2, B * 3), PI = Math.PI;
    return brush(g, W, H, S, L, 0, 0, function (v) { return v < 250; }, 0)
      .concat(dots(g, W, H, Math.max(S, B * 1.3), B, 0.45),
        brush(g, W, H, S * 1.2, L * 0.8, PI / 2, S * 0.3, function (v) { return v >= hl && v < 250; }, 1),
        brush(g, W, H, S * 2, L * 0.6, PI / 4, S * 0.5, function (v) { return v >= hl + 25 && v < 250; }, 1));
  }
  function combo(g, W, H, S, B, S2, P) {
    var dk = P.thr;
    var gd = g.map(function (v) { return v < dk ? 255 : v; }), ge = g.map(function (v) { return v < dk ? v : 255; });
    return hatch(g, W, H, dk, S2, P.min, true, S2, 0.85)
      .concat(erase(ge, W, H, dk * 0.6, 999, S2, (S2 - 1) / 2, P.min, px(P, W, P.esz)),
        dots(gd, W, H, Math.max(S, B * 1.3), B, (255 - P.dth) / 255),
        edges(g, W, H, P.sen, P.min));
  }
  // line spacing from the image's average darkness, so mid-tones come out right with this brush
  function autoSpacing(g, W, H, P) {
    if (!P.auto) return [P.gap, P.gap2];
    var B = px(P, W, P.pen), thr = P.thr, sum = 0, n = 0, ds = 0, dn = 0, ed = 0;
    for (var i = 0; i < W * H - W - 1; i++) {
      var v = g[i];
      if (v < 250) { sum += v; n++; if (v < thr * 0.55) { ds += v; dn++; } }
      if (Math.abs(v - g[i + 1]) + Math.abs(v - g[i + W]) > 40) ed++;
    }
    var busy = ed / (W * H), k = busy > 0.15 ? 0.75 : busy < 0.05 ? 1.25 : 1;
    var lo = Math.max(1, Math.round(B));
    if (P.trim) lo = Math.max(lo, Math.ceil((B + px(P, W, P.tw)) / 2 + px(P, W, P.esz)));
    function dens(m) { return Math.max(0.15, (255 - m) / 255); }
    function c(v) { return Math.max(lo, Math.min(30, Math.round(v))); }
    var a = c(B / dens(n ? sum / n : 128) * k), b = Math.max(lo, Math.min(c(B / dens(dn ? ds / dn : 40) * k), a - 1));
    return [a, b];
  }

  // the whole pipeline for one set of settings, on an already-adjusted image g
  function plan(g, W, H, P) {
    var md = P.mode, pen = px(P, W, P.pen), esz = px(P, W, P.esz);
    var er = P.era && md !== 'e', T = er ? 250 : P.thr, sp = autoSpacing(g, W, H, P), gp = sp[0];
    function fill() { return hatch(g, W, H, T, gp, P.min, P.cross, sp[1]); }
    function line() { return edges(g, W, H, P.sen, P.min); }
    function er0() { return er ? erase(g, W, H, P.thr, P.hl, gp, md === 'c' ? gp / 2 : (gp - 1) / 2, P.min, esz) : []; }
    var S;
    if ((md === 'z' || md === 'w') && P.vpass) {
      // rows top to bottom across the whole width, then the vertical touch-up (see vfix)
      var rows = sweep(g, W, H, md === 'z', P.thr, pen, esz, 1, P.ps);
      S = rows.concat(vfix(g, W, H, md === 'z', P.thr, pen, esz, rows, P, 2));
    }
    else if (md === 'z' || md === 'w') S = tileOrder(sweep(g, W, H, md === 'z', P.thr, pen, esz, 1, P.ps), W, H, P.tn);
    else if (md === 'x' || md === 'y') S = pixels(g, W, H, md === 'x', P.thr, pen);
    else if (md === 'd') S = dots(g, W, H, Math.max(gp, pen * 1.3), pen, (255 - P.dth) / 255);
    else if (md === 'p') S = painter(g, W, H, gp, pen);
    else if (md === 'm') S = combo(g, W, H, gp, pen, sp[1], P);
    else if (md === 'l') S = layered(g, W, H, gp, pen, P.hl);
    else if (md === 'h') S = fill().concat(er0());
    else if (md === 'e') S = line();
    else if (md === 'c') S = curves(g, W, H, T, gp, P.min).concat(er0());
    else S = fill().concat(er0(), line());
    if (P.trim && md !== 'z' && md !== 'w') S = S.concat(thin(S, g, W, H, pen, esz, px(P, W, P.tw), 170));
    if (P.tile && md !== 'z' && md !== 'w') S = tileSweep(S, W, H, P.tn, esz, P.guard);
    return { strokes: S, gap: sp };
  }

  /* ---------- how close is a drawing to the image ---------- */

  // draw the strokes as the phone would (black brush, white eraser, round tips) and read back ink coverage 0..1
  function rasterize(strokes, W, H, P, makeCanvas, sc) {
    sc = sc || 2;
    var c = makeCanvas(W * sc, H * sc), x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.fillRect(0, 0, W * sc, H * sc);
    x.lineCap = x.lineJoin = 'round';
    var pen = px(P, W, P.pen) * sc, esz = px(P, W, P.esz) * sc, cur = -1;
    x.beginPath();
    for (var i = 0; i < strokes.length; i++) {
      var p = strokes[i], er = p.er ? 1 : 0;
      if (er !== cur) {
        if (cur !== -1) x.stroke();
        x.beginPath(); x.strokeStyle = er ? '#fff' : '#000'; x.lineWidth = er ? esz : pen; cur = er;
      }
      x.moveTo((p[0][0] + 0.5) * sc, (p[0][1] + 0.5) * sc);
      for (var j = 1; j < p.length; j++) x.lineTo((p[j][0] + 0.5) * sc, (p[j][1] + 0.5) * sc);
    }
    if (cur !== -1) x.stroke();
    var d = x.getImageData(0, 0, W * sc, H * sc).data, out = new Float32Array(W * H), n = sc * sc;
    for (var yy = 0; yy < H; yy++) for (var xx = 0; xx < W; xx++) {
      var s = 0;
      for (var b = 0; b < sc; b++) for (var a = 0; a < sc; a++) s += d[(((yy * sc + b) * W * sc) + xx * sc + a) * 4];
      out[yy * W + xx] = 1 - s / (255 * n);
    }
    return out;
  }
  // separable box blur, repeated three times (close to a gaussian)
  // iters: 3 (default) is close to a gaussian; 1 is a plain box
  function boxBlur(src, W, H, r, iters) {
    if (r < 1) return src;
    var a = Float32Array.from(src), b = new Float32Array(W * H), x, y, s, i, n = 2 * r + 1;
    for (var it = 0; it < (iters || 3); it++) {
      for (y = 0; y < H; y++) {
        s = 0;
        for (x = -r; x <= r; x++) s += a[y * W + Math.min(W - 1, Math.max(0, x))];
        for (x = 0; x < W; x++) {
          b[y * W + x] = s / n;
          s += a[y * W + Math.min(W - 1, x + r + 1)] - a[y * W + Math.max(0, x - r)];
        }
      }
      for (x = 0; x < W; x++) {
        s = 0;
        for (y = -r; y <= r; y++) s += b[Math.min(H - 1, Math.max(0, y)) * W + x];
        for (y = 0; y < H; y++) {
          a[y * W + x] = s / n;
          s += b[Math.min(H - 1, y + r + 1) * W + x] - b[Math.max(0, y - r) * W + x];
        }
      }
    }
    void i;
    return a;
  }
  // resample a W x H map onto a CW x CH grid (area average from 3 x 3 samples per cell)
  function resample(src, W, H, CW, CH) {
    if (W === CW && H === CH) return src;
    var out = new Float32Array(CW * CH), sx = W / CW, sy = H / CH;
    for (var y = 0; y < CH; y++) for (var x = 0; x < CW; x++) {
      var s = 0;
      for (var j = 0; j < 3; j++) for (var i = 0; i < 3; i++) {
        var X = Math.min(W - 1, Math.floor((x + (i + 0.5) / 3) * sx)), Y = Math.min(H - 1, Math.floor((y + (j + 0.5) / 3) * sy));
        s += src[Y * W + X];
      }
      out[y * CW + x] = s / 9;
    }
    return out;
  }
  // SSIM's contrast-structure term (no brightness term): do edges and textures line up, and is there
  // texture in the drawing where the image has it? Flat areas only match flat areas.
  function contrastStructure(a, b, W, H, r, iters) {
    var n = W * H, aa = new Float32Array(n), bb = new Float32Array(n), ab = new Float32Array(n), i;
    for (i = 0; i < n; i++) { aa[i] = a[i] * a[i]; bb[i] = b[i] * b[i]; ab[i] = a[i] * b[i]; }
    var ma = boxBlur(a, W, H, r, iters), mb = boxBlur(b, W, H, r, iters), Saa = boxBlur(aa, W, H, r, iters), Sbb = boxBlur(bb, W, H, r, iters), Sab = boxBlur(ab, W, H, r, iters);
    var C2 = 9e-4, s = 0;
    for (i = 0; i < n; i++) {
      var va = Math.max(0, Saa[i] - ma[i] * ma[i]), vb = Math.max(0, Sbb[i] - mb[i] * mb[i]), cv = Sab[i] - ma[i] * mb[i];
      s += (2 * cv + C2) / (va + vb + C2);
    }
    return s / n;
  }
  // How close a drawing looks to the image, judged on a common grid (one cell ~ 4.4 phone px) so every
  // style is compared at the same physical scale. Both are softened by about a brush width (how a 6 px
  // pen drawing reads), then scored on structure (shapes, edges, where texture is) plus overall tone.
  // There is deliberately no per-pixel brightness match: that rewards speckled dithering that averages
  // to the right grey over clean shapes on plain paper.
  function compare(ink, tgt, W, H, P) {
    var CW = Math.max(16, Math.round((P.rw || 880) / 4.4)), CH = Math.max(16, Math.round((P.rh || 880) / 4.4));
    var ra = resample(ink, W, H, CW, CH), rb = resample(tgt, W, H, CW, CH);
    var a = boxBlur(ra, CW, CH, 1), b = boxBlur(rb, CW, CH, 1);
    var st = contrastStructure(a, b, CW, CH, 2);
    // the same seen up close: dot noise that a soft view averages away shows here as structure that
    // isn't in the image, while clean edges still line up. Photos tend to win the soft view with a
    // halftone, illustrations the sharp view with clean shapes; the sum picks well for both.
    var sharp = contrastStructure(boxBlur(ra, CW, CH, 1, 1), boxBlur(rb, CW, CH, 1, 1), CW, CH, 2, 1);
    var a3 = boxBlur(a, CW, CH, 3), b3 = boxBlur(b, CW, CH, 3), m = 0, n = CW * CH;
    for (var i = 0; i < n; i++) { var d = a3[i] - b3[i]; m += d * d; }
    m /= n;
    var cost = (1 - st) + (1 - sharp) + m;
    return { cost: cost, soft: (1 - st) + m, match: Math.max(0, Math.min(100, 100 * (1 - cost / 1.8))), ssim: st, sharp: sharp };
  }
  // what the drawing is trying to look like: the photo's darkness on white paper (and inside the circle)
  function inkTarget(base, W, H, P) {
    var t = new Float32Array(W * H), circ = P.shape === 'circle';
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
      var i = y * W + x;
      t[i] = circ && !inCircle(x, y, W, H) ? 0 : 1 - base[i] / 255;
    }
    return t;
  }

  /* ---------- auto-match ---------- */

  // a sensible starting tone from the image: stretch the 5th..95th percentiles across the range
  function autoLevels(base, P) {
    var h = new Uint32Array(256), n = 0;
    for (var i = 0; i < base.length; i++) { var v = base[i] | 0; if (v < 252) { h[v]++; n++; } }
    if (n < 50) return { br: 0, co: 0, gm: 100 };
    function pct(q) { var k = 0, c = 0; while (k < 255 && c + h[k] < q * n) { c += h[k]; k++; } return k; }
    var lo = pct(0.05), hi = pct(0.95), mid = (lo + hi) / 2;
    var f = clamp(230 / Math.max(30, hi - lo), 0.6, 2.2);
    var c = 255 * 259 * (f - 1) / (259 + 255 * f), co = Math.round(clamp(c / 2.55, -60, 60));
    var fr = 259 * (co * 2.55 + 255) / (255 * (259 - co * 2.55)), br = Math.round(clamp(-(mid - 128) * fr / 2.55, -50, 50));
    return { br: br, co: co, gm: 100 };
  }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  // what each style is allowed to change during the search, with ranges and first step sizes
  var RANGES = { br: [-70, 70, 16], co: [-80, 80, 20], gm: [40, 250, 30], thr: [30, 235, 30], dth: [150, 254, 20], sen: [0, 100, 20], hl: [120, 250, 25], tn: [2, 12, 3], ps: [1, 12, 3], lc: [0, 100, 25] };
  var SEEDS = [];
  function tunable(mode) {
    var k = ['br', 'co', 'gm'];
    if ('whbcym'.indexOf(mode) >= 0) k.push('thr');
    if (mode === 'd' || mode === 'm') k.push('dth');
    if (mode === 'e' || mode === 'b') k.push('sen');
    if (mode === 'z' || mode === 'w') k.push('ps'); // the tile count is the user's choice, not tuned
    return k;
  }

  /*
   * Search for the settings whose drawing comes closest to the image.
   * img: an image or ImageBitmap; P0: current settings (phone size, brush, shape and fit are kept);
   * env: { makeCanvas, onProgress(pct, best), onTry(P), now }; onTry sees every candidate before it is scored. Styles are screened at a reduced size, the best
   * two are tuned by coordinate descent, and the winner gets a last refinement at full size.
   */
  function autoMatch(img, P0, env) {
    var make = env.makeCanvas, report = env.onProgress || function () {}, now = env.now || function () { return Date.now(); };
    var cache = {};
    function baseFor(W, H) { var k = W + 'x' + H; if (!cache[k]) cache[k] = luminance(img, W, H, P0.fit, make); return cache[k]; }
    // k < 1 draws only the centre k x k of the canvas at full scale: a quarter of the work at k = 0.5,
    // with the brush still the right size relative to the picture
    function evaluate(P, k) {
      if (env.onTry) env.onTry(P, k);
      var G = grid(P), base = baseFor(G.W, G.H), Q = P, W = G.W, H = G.H;
      if (k < 1) {
        W = Math.max(16, Math.round(G.W * k)); H = Math.max(16, Math.round(G.H * k));
        var x0 = Math.floor((G.W - W) / 2), y0 = Math.floor((G.H - H) / 2), c = new Float32Array(W * H);
        for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) c[y * W + x] = base[(y + y0) * G.W + x + x0];
        base = c;
        Q = copy(P); Q.rw = P.rw * W / G.W; Q.rh = P.rh * H / G.H; Q.shape = 'rect';
      }
      var g = adjust(base, W, H, Q), r = plan(g, W, H, Q);
      var tg = inkTarget(base, W, H, Q), ink = rasterize(r.strokes, W, H, Q, make, 2), sc = compare(ink, tg, W, H, Q);
      var si = 0, st = 0;
      for (var q = 0; q < ink.length; q++) { si += ink[q]; st += tg[q]; }
      sc.inkMean = si / ink.length; sc.tgtMean = st / tg.length;
      // drawing time: a little for every stroke (ties go to the cleaner drawing), much more past ~50k
      // strokes (about 4 h on the phone)
      var full = r.strokes.length * (G.W * G.H) / (W * H);
      sc.strokes = full;
      var extra = full / 1e6 + Math.max(0, full - 50000) / 100000;
      sc.comb = sc.cost + extra;
      sc.cost = sc.cost + extra;
      return sc;
    }
    var G0 = grid(withDefaults({ mode: 'h', rw: P0.rw, rh: P0.rh, res: P0.res }));
    var lv = autoLevels(baseFor(G0.W, G0.H), P0);
    var start = withDefaults(P0);
    // pixel styles start neutral (halftoning handles mid-tones); line styles start from auto-levels
    var px0 = isPixel(P0.mode || 'z');
    start.br = px0 ? 0 : lv.br; start.co = px0 ? 0 : lv.co; start.gm = px0 ? 100 : lv.gm; start.auto = true; start.sm = 0;
    // detail grid for line styles: roughly two cells per brush width
    start.res = clamp(Math.round(2 * (start.rw || 880) / start.pen), 120, 320);

    // always the pixel sweep unless a caller asks for other styles
    var modes = env.modes || ['z'];
    var K = 0.65, done = 0, total = modes.length * 24 + 3 * 18 + 9 + 2 + 12, best = null;
    function tick(extra) { done++; report(Math.min(99, Math.round(100 * done / total)), best, extra); }

    // coordinate descent: nudge each setting up and down, keep what helps, halve the steps when stuck
    function descend(item, k, budget, only) {
      var keys = only || tunable(item.P.mode), step = {}, cur = item, evals = 0;
      keys.forEach(function (q) { step[q] = RANGES[q][2]; });
      while (evals < budget) {
        var improved = false;
        for (var i = 0; i < keys.length && evals < budget; i++) {
          var q = keys[i];
          for (var sgn = -1; sgn <= 1 && evals < budget; sgn += 2) {
            var P = copy(cur.P), v = clamp(P[q] + sgn * step[q], RANGES[q][0], RANGES[q][1]);
            if (v === P[q]) continue;
            P[q] = v;
            var r = evaluate(P, k); evals++;
            if (r.cost < cur.cost - 1e-6) { cur = { P: P, cost: r.cost, match: r.match, comb: r.comb }; improved = true; }
            if (k === K && (!best || cur.cost < best.cost)) best = cur;
            tick();
          }
        }
        if (!improved) {
          var small = true;
          keys.forEach(function (q) { step[q] = Math.max(2, Math.round(step[q] / 2)); if (step[q] > 4) small = false; });
          if (small) break;
        }
      }
      return cur;
    }

    function lineSearch(item, k, key, values) {
      values.forEach(function (v) {
        v = clamp(v, RANGES[key][0], RANGES[key][1]);
        if (v === item.P[key]) { tick(); return; }
        var P = copy(item.P); P[key] = v;
        var r = evaluate(P, k);
        if (r.cost < item.cost) item = { P: P, cost: r.cost, match: r.match, comb: r.comb };
        tick();
      });
      return item;
    }

    var lookBest = [];
    // 1. every style at half size, with a quick brightness and midtones correction (each style darkens differently)
    var ranked = modes.map(function (m) {
      var P = copy(start); P.mode = m;
      if (m === 'e') P.sen = 55;
      var r = evaluate(P, K);
      var item = { P: P, cost: r.cost, match: r.match, comb: r.comb };
      tick(m);
      // outline-only can't reproduce tone, so it gets one try
      if (m === 'e') return item;
      // contrast and midtones work together; a 6 px pen saturates, so the dithered sweep usually wants less
      // contrast and deeper midtones than the photo. Local contrast stays as set (default 50).
      var looks = m === 'z' || m === 'x'
        ? [{ lc: P.lc, a: ['co', [-50, -30, -10, 10]], b: ['gm', [70, 100, 140]] }]
        : [{ lc: P.lc, a: ['co', [-25, 0, 25]], b: ['gm', [75, 100, 130]] }];
      looks.forEach(function (lk) {
        var before = item, lkBest = null, bs = lk.b ? lk.b[1] : [null];
        lk.a[1].forEach(function (av) {
          bs.forEach(function (bv) {
            var Q = copy(P); Q[lk.a[0]] = av; if (lk.b) Q[lk.b[0]] = bv; Q.lc = lk.lc;
            var rq = evaluate(Q, K), c = { P: Q, cost: rq.cost, match: rq.match, comb: rq.comb };
            if (!lkBest || c.cost < lkBest.cost) lkBest = c;
            if (rq.cost < item.cost) item = c;
            tick();
          });
        });
        // the best of each look also goes to the full-size final, so a crop can't decide the look alone
        if (looks.length > 1 && lkBest) lookBest.push(lineSearch(lkBest, K, 'br', [lkBest.P.br - 12, lkBest.P.br + 12]));
        void before;
      });
      item = lineSearch(item, K, 'br', [item.P.br - 24, item.P.br - 12, item.P.br + 12, item.P.br + 24]);
      if (!best || item.cost < best.cost) best = item;
      return item;
    }).sort(function (a, b) { return a.cost - b.cost; });

    // 2. all of each style's settings, for the three closest styles
    var finals = ranked.slice(0, 3);
    lookBest.forEach(function (c) { if (finals.indexOf(c) < 0) finals.push(c); });
    var tuned = finals.map(function (it) { return descend(it, K, 18); }).sort(function (a, b) { return a.cost - b.cost; });

    // 3. judge the finalists on the whole picture, then refine the winner at full size
    var win = null, perMode = {};
    var perLook = {};
    function lookOf(P) { return P.lc > 0 ? 'local' : 'plain'; }
    function keep(c) {
      if (!perMode[c.P.mode] || c.cost < perMode[c.P.mode].cost) perMode[c.P.mode] = c;
      if (!perLook[lookOf(c.P)] || c.cost < perLook[lookOf(c.P)].cost) perLook[lookOf(c.P)] = c;
      if (!win || c.comb < win.comb) win = c;
    }
    tuned.forEach(function (t) {
      var f = evaluate(t.P, 1);
      t.full = f.match;
      keep({ P: t.P, cost: f.cost, match: f.match, comb: f.comb });
      tick();
    });
    // finalists swap tone settings: styles of one family often share the best tone, and the crop can mislead
    tuned.forEach(function (t) {
      tuned.forEach(function (o) {
        if (o === t || (o.P.br === t.P.br && o.P.co === t.P.co && o.P.gm === t.P.gm)) return;
        var Q = copy(t.P); Q.br = o.P.br; Q.co = o.P.co; Q.gm = o.P.gm;
        var f = evaluate(Q, 1);
        keep({ P: Q, cost: f.cost, match: f.match, comb: f.comb });
        tick();
      });
    });
    // starting points that have worked well for the pixel sweep (it is greedy, so its score is bumpy)
    SEEDS.forEach(function (sd) {
      if (modes.indexOf(sd.mode) < 0) return;
      var Q = copy(start); for (var k in sd) Q[k] = sd[k];
      var f = evaluate(Q, 1);
      keep({ P: Q, cost: f.cost, match: f.match, comb: f.comb });
      tick();
    });
    best = win;
    if (env.debug) env.debug(tuned.map(function (t) { return t.P.mode + ' crop ' + t.match.toFixed(1) + ' full ' + t.full.toFixed(1) + ' ' + ['br', 'co', 'gm', 'thr', 'tn', 'ps'].map(function (k) { return k + t.P[k]; }).join(' '); }));
    var two = Object.keys(perMode).map(function (k) { return perMode[k]; }).sort(function (a, b) { return a.cost - b.cost; }).slice(0, 2);
    two.forEach(function (c) { keep(descend(c, 1, 6)); });
    // the other look gets a short refinement too, so both choices offered are tuned at full size
    Object.keys(perLook).forEach(function (k) { if (k !== lookOf(win.P)) keep(descend(perLook[k], 1, 4)); });
    // 4. tone balance: shift brightness (bisection) until the drawing uses as much ink overall as the
    // picture is dark, so a drawing that came out heavy gets lighter and a pale one darker
    function balance(c) {
      var lo = -70, hi = 70, P = copy(c.P), r = evaluate(P, 1);
      // light dithering takes many more strokes than solid ink: don't lighten past ~60k strokes (about 5 h)
      var cap = Math.max(60000, r.strokes * 1.3);
      var out = { P: P, cost: r.cost, match: r.match, comb: r.comb, off: r.inkMean - r.tgtMean, strokes: r.strokes };
      for (var it = 0; it < 7 && Math.abs(r.inkMean - r.tgtMean) > 0.015; it++) {
        var tooMany = r.strokes > cap;
        if (r.inkMean > r.tgtMean && !tooMany) lo = P.br; else hi = P.br;   // too much ink: brighter
        var Q = copy(P); Q.br = Math.round((lo + hi) / 2);
        if (Q.br === P.br) break;
        P = Q; r = evaluate(P, 1); tick();
        var off = r.inkMean - r.tgtMean;
        if (r.strokes <= cap && Math.abs(off) < Math.abs(out.off)) out = { P: P, cost: r.cost, match: r.match, comb: r.comb, off: off, strokes: r.strokes };
      }
      return out;
    }
    // very low contrast can make the sweep fall off a cliff (a hair too dark, then blank), so also balance
    // from a couple of normal-contrast starting points and keep the best balanced drawing
    var startStrokes = evaluate(win.P, 1).strokes, tries = [win];
    [[0, 100], [0, 140]].forEach(function (cg) {
      if (cg[0] === win.P.co && cg[1] === win.P.gm) return;
      var Q = copy(win.P); Q.co = cg[0]; Q.gm = cg[1]; Q.br = 0;
      tries.push({ P: Q });
    });
    var bal = tries.map(balance), capAll = Math.max(60000, startStrokes * 1.3);
    var ok = bal.filter(function (b) { return Math.abs(b.off) <= 0.05 && b.strokes <= capAll; });
    win = ok.length ? ok.sort(function (x, y) { return x.cost - y.cost; })[0]
      : bal.sort(function (x, y) { return Math.abs(x.off) - Math.abs(y.off); })[0];
    if (env.debug) env.debug(['balanced: br ' + win.P.br + ', ink - picture ' + win.off.toFixed(3)]);
    done = total; report(100, win);
    var looks = {};
    Object.keys(perLook).forEach(function (k) { looks[k] = { P: perLook[k].P, match: perLook[k].match }; });
    return { P: win.P, match: win.match, look: lookOf(win.P), looks: looks, ranking: ranked.map(function (r) { return { mode: r.P.mode, match: Math.round(r.match) }; }) };
  }

  /* ---------- finding the sticker canvas in a phone screenshot ---------- */

  /*
   * data: RGBA pixels of a screenshot W x H. Returns the drawing area { x, y, w, h, shape, colour, score }
   * in screenshot pixels, or null when nothing on screen looks like a canvas.
   * The canvas is an area of one flat colour (HeyTea: light grey inside a white card). For each colour that
   * covers a fair part of the screen, the rows holding a good share of it form bands, and within a band the
   * columns do too: that is a rectangle with exact edges. Strokes already drawn only lower those shares, so
   * a canvas with a drawing on it is still found. The winner is the largest rectangle whose inside edges are
   * mostly its colour and that doesn't run into the screen edges (status bars, banners and the page itself).
   */
  function findCanvas(data, W, H, debug) {
    var s = Math.max(1, Math.round(Math.min(W, H) / 300)), cw = Math.floor(W / s), ch = Math.floor(H / s), n = cw * ch, x, y, i, k;
    // candidate colours: the averages of flat s x s cells, grouped
    var groups = [];
    for (y = 0; y < ch; y++) for (x = 0; x < cw; x++) {
      var r = 0, g = 0, b = 0, lo = 255, hi = 0;
      for (var yy = y * s; yy < y * s + s; yy++) for (var xx = x * s; xx < x * s + s; xx++) {
        k = (yy * W + xx) * 4;
        var l = 0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2];
        r += data[k]; g += data[k + 1]; b += data[k + 2];
        if (l < lo) lo = l; if (l > hi) hi = l;
      }
      if (hi - lo > 6) continue;
      r /= s * s; g /= s * s; b /= s * s;
      for (i = 0; i < groups.length; i++) {
        var q = groups[i];
        if (Math.abs(q.c[0] - r) <= 4 && Math.abs(q.c[1] - g) <= 4 && Math.abs(q.c[2] - b) <= 4) { q.n++; break; }
      }
      if (i === groups.length) groups.push({ c: [r, g, b], n: 1 });
    }
    groups = groups.filter(function (q) { return q.n >= 0.003 * n; }).sort(function (a, b) { return b.n - a.n; }).slice(0, 8);

    // runs of indices whose count reaches `min`, joining gaps up to `gap`
    function runs(cnt, len, min, gap) {
      var out = [], st = -1, last = -1;
      for (var v = 0; v < len; v++) {
        if (cnt[v] >= min) { if (st < 0 || v - last > gap + 1) { if (st >= 0) out.push([st, last]); st = v; } last = v; }
      }
      if (st >= 0) out.push([st, last]);
      return out;
    }
    var cands = [];
    groups.forEach(function (q) {
      // mc: the canvas colour; mi: ink (anything clearly darker), which counts on a light canvas only when growing its edges
      var c = q.c, lum = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2], light = lum > 150, mc = new Uint8Array(W * H), mi = new Uint8Array(W * H), rowC = new Uint32Array(H);
      for (y = 0; y < H; y++) for (x = 0; x < W; x++) {
        k = (y * W + x) * 4; i = y * W + x;
        if (Math.abs(data[k] - c[0]) <= 6 && Math.abs(data[k + 1] - c[1]) <= 6 && Math.abs(data[k + 2] - c[2]) <= 6) { mc[i] = 1; rowC[y]++; }
        else if (light && 0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2] < lum - 30) mi[i] = 1;
      }
      var gy = Math.max(2, Math.round(0.002 * H)), gx = Math.max(2, Math.round(0.002 * W));
      // fractions of canvas colour (and of colour or ink) along a line, over [a, b]
      function frac(horiz, v, a, b2, ink) {
        var hit = 0, tot = 0;
        for (var u = a; u <= b2; u++) { var p = horiz ? v * W + u : u * W + v; tot++; hit += mc[p] || (ink && mi[p]) ? 1 : 0; }
        return hit / Math.max(1, tot);
      }
      function mid(horiz, v, a, b2, ink) { return frac(horiz, v, Math.round(a + (b2 - a) * 0.2), Math.round(b2 - (b2 - a) * 0.2), ink); }
      runs(rowC, H, Math.max(4, 0.03 * W), gy).forEach(function (ry) {
        var colC = new Uint32Array(W), hgt = ry[1] - ry[0] + 1;
        for (y = ry[0]; y <= ry[1]; y++) for (x = 0; x < W; x++) colC[x] += mc[y * W + x];
        runs(colC, W, Math.max(4, 0.03 * hgt), gx).forEach(function (rx) {
          // the rows again, within these columns only, so a wider band elsewhere doesn't stretch the canvas
          var x0 = rx[0], x1 = rx[1], rc = new Uint32Array(H);
          for (y = ry[0]; y <= ry[1]; y++) for (x = x0; x <= x1; x++) rc[y] += mc[y * W + x];
          var rr = runs(rc, H, Math.max(4, 0.03 * (x1 - x0 + 1)), gy).sort(function (a, b) { return (b[1] - b[0]) - (a[1] - a[0]); })[0];
          if (!rr) return;
          var y0 = rr[0], y1 = rr[1];
          // grow each edge through lines that are mostly canvas or ink and still show some canvas: a drawing
          // already on the canvas can cover rows or columns near its edges
          // how far an edge at v can move in direction d: through lines that are mostly canvas or ink, as long
          // as canvas colour shows again within a short stretch (solid ink rows inside a drawing are crossed,
          // the frame or page outside is not)
          function grow(horiz, v, d, a, b2, lim) {
            var look = Math.max(3, Math.round(0.04 * (b2 - a + 1)));
            for (;;) {
              var t = v + d, ok = -1;
              for (var j = 0; j < look && t >= 0 && t <= lim; j++, t += d) {
                if (frac(horiz, t, a, b2, true) < 0.5) break;
                if (frac(horiz, t, a, b2) >= 0.003) { ok = t; break; }
              }
              if (ok < 0) {
                // a band of solid ink at the edge (a drawing that reaches it) is crossed only when a light line
                // that is not canvas, like the frame, ends it within a quarter of the canvas; a dark page doesn't
                var cap = Math.round(0.25 * (b2 - a + 1)), u = v + d, n2 = 0;
                while (n2 < cap && u >= 0 && u <= lim && frac(horiz, u, a, b2, true) >= 0.5 && frac(horiz, u, a, b2) < 0.003) { u += d; n2++; }
                if (n2 > 0 && n2 < cap && u >= 0 && u <= lim) {
                  if (frac(horiz, u, a, b2, true) >= 0.5) { v = u; continue; }          // canvas again past the band
                  if (lightFrac(horiz, u, a, b2) >= 0.5) { v = u - d; continue; }     // the frame ends it
                }
                return v;
              }
              v = ok;
            }
          }
          function lightFrac(horiz, v, a, b2) {
            var hit = 0, tot = 0;
            for (var u = a; u <= b2; u++) {
              var p = horiz ? v * W + u : u * W + v, k2 = p * 4;
              tot++;
              if (!mc[p] && 0.299 * data[k2] + 0.587 * data[k2 + 1] + 0.114 * data[k2 + 2] >= lum - 30) hit++;
            }
            return hit / Math.max(1, tot);
          }
          for (var pass = 0; pass < 2; pass++) {
            y0 = grow(true, y0, -1, x0, x1, H - 1); y1 = grow(true, y1, 1, x0, x1, H - 1);
            x0 = grow(false, x0, -1, y0, y1, W - 1); x1 = grow(false, x1, 1, y0, y1, W - 1);
          }
          var wid = x1 - x0 + 1, h = y1 - y0 + 1, area = wid * h, asp = wid / h;
          if (area < 0.03 * W * H || area > 0.8 * W * H || asp < 0.35 || asp > 2.8) return;
          var touch = (x0 === 0) + (x1 === W - 1) + (y0 === 0) + (y1 === H - 1);
          if (touch > 1) return;
          // 3% inside each edge the line is mostly canvas or ink...
          var dy = Math.max(1, Math.round(0.03 * h)), dx = Math.max(1, Math.round(0.03 * wid));
          var edge = (mid(true, y0 + dy, x0, x1, true) + mid(true, y1 - dy, x0, x1, true) + mid(false, x0 + dx, y0, y1, true) + mid(false, x1 - dx, y0, y1, true)) / 4;
          if (edge < 0.25) return;
          // ...and just outside it is something else (a frame, the page), or it isn't a canvas
          var out = 0, sides = 0, o = 3;
          if (y0 - o >= 0) { out += mid(true, y0 - o, x0, x1); sides++; }
          if (y1 + o < H) { out += mid(true, y1 + o, x0, x1); sides++; }
          if (x0 - o >= 0) { out += mid(false, x0 - o, y0, y1); sides++; }
          if (x1 + o < W) { out += mid(false, x1 + o, y0, y1); sides++; }
          if (sides && out / sides > 0.3) return;
          // round canvas: the corners are not canvas colour
          var cs = Math.max(2, Math.round(0.06 * Math.min(wid, h))), corner = 0;
          [[x0, y0], [x1 - cs + 1, y0], [x0, y1 - cs + 1], [x1 - cs + 1, y1 - cs + 1]].forEach(function (p) {
            for (var b3 = 0; b3 < cs; b3++) for (var a3 = 0; a3 < cs; a3++) corner += mc[(p[1] + b3) * W + p[0] + a3];
          });
          corner /= 4 * cs * cs;
          var score = area * edge * (touch ? 0.4 : 1);
          if (debug) debug({ colour: c.map(Math.round), x: x0, y: y0, w: wid, h: h, edge: edge, out: sides ? out / sides : null, score: score / (W * H) });
          cands.push({ x: x0, y: y0, w: wid, h: h, shape: corner < 0.15 && edge > 0.5 ? 'circle' : 'rect', colour: c.map(Math.round), score: score });
        });
      });
    });
    // a region lying inside another candidate is something drawn on that canvas, not the canvas
    function inside(a, b) { return a !== b && a.x >= b.x - 2 && a.y >= b.y - 2 && a.x + a.w <= b.x + b.w + 2 && a.y + a.h <= b.y + b.h + 2 && (a.w < b.w - 4 || a.h < b.h - 4 || a.colour.join() !== b.colour.join()); }
    var best = null;
    cands.forEach(function (a) {
      if (cands.some(function (b) { return inside(a, b); })) return;
      if (!best || a.score > best.score) best = a;
    });
    if (best) best.score = Math.round(best.score / (W * H) * 1000) / 1000;
    return best;
  }

  /*
   * The brush and eraser buttons, from the same screenshot (taken with the pen picked, so HeyTea's tool panel
   * is open). Below the canvas (from row y0), the selected tool sits in a light grey pill; the items in that
   * row, left to right, are Brush, Eraser and a tick. Returns { pen: [x, y], eraser: [x, y], selected } in
   * screenshot pixels, or null when no such row is found (the panel is closed, or it is another app).
   */
  function findTools(data, W, H, y0) {
    function lum(x, y) { var k = (y * W + x) * 4; return 0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2]; }
    function same(a, b) { return Math.abs(data[a] - data[b]) <= 2 && Math.abs(data[a + 1] - data[b + 1]) <= 2 && Math.abs(data[a + 2] - data[b + 2]) <= 2; }
    var x, y, pills = [];
    // rows holding a light grey run 10..45% of the width with lighter pixels at both ends: the pill's top and
    // bottom parts (text breaks up the rows in between)
    for (y = Math.max(0, y0 | 0); y < H; y++) {
      var best = null, st = 0;
      for (x = 1; x <= W; x++) {
        if (x < W && same((y * W + x) * 4, (y * W + st) * 4)) continue;
        var len = x - st, l = lum(st, y);
        if (len >= 0.1 * W && len <= 0.45 * W && l >= 228 && l <= 252 && st > 0 && x < W && lum(st - 1, y) > l + 1 && lum(x, y) > l + 1) {
          if (!best || len > best[1] - best[0]) best = [st, x - 1];
        }
        st = x;
      }
      if (best) pills.push([y, best[0], best[1]]);
    }
    if (!pills.length) return null;
    // group rows into pills: close rows (text up to 3% of the height tall between them) with overlapping runs
    var groups = [], g = null;
    pills.forEach(function (p) {
      if (g && p[0] - g.y1 <= 0.03 * H && p[1] < g.x1 && p[2] > g.x0) { g.y1 = p[0]; g.x0 = Math.min(g.x0, p[1]); g.x1 = Math.max(g.x1, p[2]); g.n++; }
      else { g = { y0: p[0], y1: p[0], x0: p[1], x1: p[2], n: 1 }; groups.push(g); }
    });
    groups = groups.filter(function (q) { return q.y1 - q.y0 >= 0.015 * H && q.y1 - q.y0 <= 0.08 * H; });
    for (var gi = 0; gi < groups.length; gi++) {
      var pl = groups[gi], cy = Math.round((pl.y0 + pl.y1) / 2), items = [], s0 = -1, last = -1, gap = 0.02 * W;
      // the row's items: columns with something drawn in them (icons, labels), split at wide gaps
      for (x = 0; x < W; x++) {
        var on = false;
        for (y = pl.y0; y <= pl.y1 && !on; y += 2) if (lum(x, y) < 215) on = true;
        if (on) { if (s0 < 0 || x - last > gap) { if (s0 >= 0) items.push([s0, last]); s0 = x; } last = x; }
      }
      if (s0 >= 0) items.push([s0, last]);
      if (items.length < 2) continue;
      var mid = items.map(function (r) { return Math.round((r[0] + r[1]) / 2); });
      var inPill = mid.map(function (m) { return m >= pl.x0 && m <= pl.x1; });
      if (!inPill[0] && !inPill[1]) continue;
      return { pen: [mid[0], cy], eraser: [mid[1], cy], selected: inPill[0] ? 'pen' : 'eraser' };
    }
    return null;
  }

  /*
   * HeyTea's smallest brush and eraser on screen, in px. They are sized in dp, about 3 dp: 10.5 px on a
   * 560 dpi phone (measured 10.7 px brush, 10 to 10.7 px eraser, on a 1015 px wide canvas). With the screen
   * density (Android's dpi, from "adb shell wm density") that is exact; without it, from the canvas width.
   */
  function toolSize(canvasW, dpi) {
    var v = dpi ? 3 * dpi / 160 : canvasW * 10.6 / 1015;
    return Math.max(1, Math.round(v * 2) / 2);
  }

  /* ---------- script for the phone ---------- */

  function sh(lines) { return lines.join('\n') + '\n'; }
  var HEAD = ['#!/system/bin/sh', '[ -z "$DRAW_LF" ] && { tr -d "\\r" < "$0" > /sdcard/.draw_lf.sh; DRAW_LF=1 sh /sdcard/.draw_lf.sh "$@"; exit $?; } #'];
  // HeyTea ignores a touch that starts outside the canvas (the planner lets edge strokes reach a cell past it,
  // and those were dropped whole), so every point is kept on the canvas; the round tip still reaches the edge
  // Touches also stay EDGE px inside the canvas: a canvas entered or found a couple of pixels too big put 423
  // presses of one drawing just outside it, and HeyTea answered with a stray erased line from the canvas corner.
  // The round tip (about 5 px across each way) still inks up to the edge from there.
  var EDGE = 3;
  function inX(Ph, v) { return Math.max(Ph.rx + EDGE, Math.min(Ph.rx + Ph.rw - 1 - EDGE, v)); }
  function inY(Ph, v) { return Math.max(Ph.ry + EDGE, Math.min(Ph.ry + Ph.rh - 1 - EDGE, v)); }
  // HeyTea leaves off the last 20..32 ms of every stroke (measured with commands back to back: a 40 ms swipe of
  // 253 px lost 124 px typically and 144 at worst, 80 ms 60/96, 120 ms 49/68). Lines are drawn there and back
  // and take at least 80 ms, so neither pass loses half; taps are never cut and stay quick.
  // Dots: on a canvas full of strokes HeyTea ignores a touch that doesn't move by the time it reads it, so quick
  // taps vanish: on a 36,582-stroke drawing, 0 of 40 taps of 40 ms came out, 88..92% of 150..200 ms ones, and
  // every dot drawn as press, 2 px aimed move, release (90 of 90). The swipe method (no motion events) uses
  // 150 ms taps; the default draws dots as that tiny aimed stroke.
  var LINE_MS = 80, TAP_MS = 150;
  function fpts(p, W, H, Ph) {
    var Pt = p.map(function (a) { return [inX(Ph, Ph.rx + (a[0] + 0.5) / W * Ph.rw), inY(Ph, Ph.ry + (a[1] + 0.5) / H * Ph.rh)]; }), out = [Pt[0]];
    for (var i = 1; i < Pt.length; i++) {
      var a = Pt[i - 1], b = Pt[i], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 40));
      for (var k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
    }
    return out;
  }
  function fstroke(L, Pt, id, Ph) {
    var dev = Ph.tdev || '/dev/input/event8', sx = Ph.mx / Ph.scw, sy = Ph.my / Ph.sch;
    function X(a) { return Math.round(a[0] * sx); }
    function Y(a) { return Math.round(a[1] * sy); }
    function ev(t) {
      if (Ph.mc) L.push('sendevent ' + dev + ' ' + t.join(' '));
      else for (var i = 0; i < t.length; i += 3) L.push('sendevent ' + dev + ' ' + t.slice(i, i + 3).join(' '));
    }
    ev([3, 57, id, 3, 48, 12, 3, 53, X(Pt[0]), 3, 54, Y(Pt[0]), 1, 330, 1, 1, 325, 1, 0, 0, 0]);
    for (var i = 1; i < Pt.length; i++) ev([3, 53, X(Pt[i]), 3, 54, Y(Pt[i]), 0, 0, 0]);
    ev([3, 57, -1, 1, 330, 0, 1, 325, 0, 0, 0, 0]);
  }
  function taps(text) {
    return (text || '').split(';').map(function (s) { return s.trim().split(/[ ,]+/).map(Number); })
      .filter(function (a) { return a.length === 2 && !a.some(isNaN); });
  }
  function toolSwitch(eraser, L, Ph) {
    var bx = eraser ? Ph.ex : Ph.tx, by = eraser ? Ph.ey : Ph.ty, d = Ph.sd || 2, pr = Ph.pt;
    var list = (bx || by ? [[bx, by]] : []).concat(taps(eraser ? Ph.ex2 : Ph.tx2));
    L.push('# Tool: ' + (eraser ? 'eraser' : 'pen'));
    L.push('sleep ' + d / 2);
    if (!list.length) { L.push("printf '\\n%s\\n' \"Switch to the " + (eraser ? 'eraser' : 'pen') + " now\""); L.push('sleep ' + d * 5); }
    else list.forEach(function (m) {
      L.push(pr > 0 ? 'input swipe ' + m[0] + ' ' + m[1] + ' ' + m[0] + ' ' + m[1] + ' ' + pr : 'input tap ' + m[0] + ' ' + m[1]);
      L.push('sleep ' + d);
    });
  }
  // Ph: phone settings { rx, ry, rw, rh, method: 'sw'|'ws'|'pl'|'mo'|'on'|'fe', dur, ex, ey, tx, ty, ex2, tx2, sd, pt, tdev, mx, my, scw, sch, mc }
  // canvas edges on screen, tool sizes, how the pen moves, tool buttons, and the raw touch device for 'fe'
  var PHONE_DEFAULTS = {
    rx: 100, ry: 600, rw: 880, rh: 880, pen: 6, esz: 8, method: 'mo', dur: 100,
    ex: 0, ey: 0, tx: 0, ty: 0, ex2: '', tx2: '', sd: 2, pt: 120,
    tdev: '/dev/input/event8', mx: 121999, my: 265599, scw: 1220, sch: 2656, mc: false
  };
  /*
   * HeyTea smooths every stroke: for each touch event it reads, the pen moves halfway from where it is towards
   * the finger, and lifting the finger doesn't move it further. Measured: press, one move, lift draws exactly
   * half the line; adding a wiggle at the end leaves 1/8 undrawn; any line is exact when each move aims at
   * twice the step (pen + 2 * (target - pen)), on a fresh canvas and on one with 6,500 strokes alike.
   * A fast swipe is read only about once per screen frame, and a canvas full of strokes renders slowly, so
   * swipes lose more and more of each line as a drawing grows (100 ms lines: 50 px lost of 253 on a fresh
   * canvas, 189 px at 6,500 strokes). So by default ('mo') a line is sent as separate motion events, each read
   * on its own, aimed at twice the step. Dots are single taps, which are always exact.
   * 'sw' (swipes, for Android before 10, which has no motionevent) draws each line there and back at >= 80 ms.
   */
  function aimed(L, pts, Ph) {
    // pts: screen points of one stroke; the finger may leave the canvas but not the screen
    var sw = +Ph.scw || 1440, shh = +Ph.sch || 3200, MAX = 260;
    function onScreen(v) { return v[0] >= 1 && v[0] <= sw - 2 && v[1] >= 1 && v[1] <= shh - 2; }
    var pen = pts[0];
    L.push('input motionevent DOWN ' + pen[0] + ' ' + pen[1]);
    for (var i = 1; i < pts.length; i++) {
      var to = pts[i], d = Math.hypot(to[0] - pen[0], to[1] - pen[1]);
      if (!d) continue;
      for (var k = Math.max(1, Math.ceil(d / MAX)); k < 4096; k *= 2) {
        var ok = true, fin = [];
        for (var j = 1; j <= k && ok; j++) {
          var t = [Math.round(pen[0] + (to[0] - pen[0]) * j / k), Math.round(pen[1] + (to[1] - pen[1]) * j / k)];
          var prev = j === 1 ? pen : [Math.round(pen[0] + (to[0] - pen[0]) * (j - 1) / k), Math.round(pen[1] + (to[1] - pen[1]) * (j - 1) / k)];
          var aim = [2 * t[0] - prev[0], 2 * t[1] - prev[1]];
          if (!onScreen(aim)) ok = false; else fin.push(aim);
        }
        if (ok) { fin.forEach(function (a) { L.push('input motionevent MOVE ' + a[0] + ' ' + a[1]); }); break; }
      }
      pen = to;
    }
    L.push('input motionevent UP ' + pen[0] + ' ' + pen[1]);
  }
  /*
   * 'on': motion events that never leave the line. Each event moves the pen halfway to the finger, so touching
   * down at A and sending k events at B draws all but 1/2^k of the line (measured on a canvas of 33,000 strokes:
   * 1/2, 3/4, 7/8, 15/16). A long line is drawn as two halves instead, each one press, one event at the far end
   * and a lift, which covers exactly half: 6 events for any length. Each event is read on its own, so a slow,
   * busy canvas loses nothing (swipes lose most of every line there). The finger lifts where the pen has got to,
   * as with aimed events, never at the far end: lifting at the end and pressing again on the same spot left a
   * handful of eraser strokes in a 37,862-stroke drawing starting from the canvas's top-left corner.
   */
  function along(L, pts, Ph) {
    var tol = Math.max(1, 0.25 * (+Ph.pen || 6)), pen;
    function ev(t, a) { L.push('input motionevent ' + t + ' ' + a[0] + ' ' + a[1]); }
    function down(a) { pen = a.slice(); ev('DOWN', a); }
    function move(b) { ev('MOVE', b); pen[0] += (b[0] - pen[0]) / 2; pen[1] += (b[1] - pen[1]) / 2; }
    function up() { ev('UP', [Math.round(pen[0]), Math.round(pen[1])]); }
    var q = pts.filter(function (a, i) { return !i || a[0] !== pts[i - 1][0] || a[1] !== pts[i - 1][1]; });
    if (q.length === 2) {
      var a = q[0], b = q[1], k = Math.max(1, Math.ceil(Math.log2(Math.hypot(b[0] - a[0], b[1] - a[1]) / tol)));
      if (k > 4) { down(a); move(b); up(); down(b); move(a); up(); return; }
      down(a); for (var j = 0; j < k; j++) move(b); up(); return;
    }
    down(q[0]);
    for (var i = 1; i < q.length; i++) {
      for (var n = 0; n < 12 && Math.hypot(q[i][0] - pen[0], q[i][1] - pen[1]) >= tol; n++) move(q[i]);
    }
    up();
  }
  function script(strokes, W, H, Ph) {
    function X(p) { return Math.round(inX(Ph, Ph.rx + (p[0] + 0.5) / W * Ph.rw)); }
    function Y(p) { return Math.round(inY(Ph, Ph.ry + (p[1] + 0.5) / H * Ph.rh)); }
    var ms = Math.max(LINE_MS, +Ph.dur || 100);
    function swipe(a, b) { var tap = X(a) === X(b) && Y(a) === Y(b); L.push('input swipe ' + X(a) + ' ' + Y(a) + ' ' + X(b) + ' ' + Y(b) + ' ' + (tap ? TAP_MS : ms)); }
    // dots in a row that overlap anyway (no more than 3/4 of the brush apart) are drawn as one aimed line; a
    // dot on its own is a press, a 2 px aimed move (the pen goes 1 px) and a release
    var run = [], gap = 0.75 * (+Ph.pen || 6), sw = +Ph.scw || 1440;
    function dotRun(x, y) {
      var last = run[run.length - 1];
      if (last && (last[1] !== y || Math.abs(x - last[0]) > gap)) flushDots();
      run.push([x, y]);
    }
    function flushDots() {
      if (!run.length) return;
      var a = run[0], b = run[run.length - 1];
      if (run.length > 1 && (a[0] !== b[0] || a[1] !== b[1])) (Ph.method === 'on' ? along : aimed)(L, [a, b], Ph);
      else { var d = a[0] + 2 < sw - 1 ? 2 : -2; L.push('input motionevent DOWN ' + a[0] + ' ' + a[1], 'input motionevent MOVE ' + (a[0] + d) + ' ' + a[1], 'input motionevent UP ' + (a[0] + d / 2) + ' ' + a[1]); }
      for (var k = 0; k < run.length; k++) L.push(STROKE_END);
      run = [];
    }
    var L = HEAD.concat(['# HeyTea sticker auto-draw: ' + strokes.length + ' strokes' + (Ph.method === 'sw' ? ', each line there and back' : Ph.method === 'mo' ? ', lines as aimed motion events' : Ph.method === 'on' ? ', lines as motion events along each line' : Ph.method === 'ws' ? ', one swipe per line' : Ph.method === 'pl' ? ', one ' + ms + ' ms swipe per segment' : '')]), tool = 0, sid = 0;
    // start with the brush: a run that begins with the eraser picked would erase its first tile instead
    if (Ph.tx || Ph.ty || (Ph.tx2 || '').trim()) toolSwitch(0, L, Ph);
    strokes.forEach(function (p) {
      var t = p.er ? 1 : 0, back = p.slice().reverse(), moves = p.some(function (q) { return X(q) !== X(p[0]) || Y(q) !== Y(p[0]); });
      if (t !== tool) { flushDots(); tool = t; toolSwitch(t, L, Ph); }
      if (Ph.method === 'fe') {
        fstroke(L, fpts(p, W, H, Ph), (sid++) % 60000 + 1, Ph);
        if (moves) fstroke(L, fpts(back, W, H, Ph), (sid++) % 60000 + 1, Ph);
      } else if (Ph.method === 'pl') {
        // exactly what the old web page wrote: one swipe per segment, all at the same slow speed, never back
        if (!moves) L.push('input swipe ' + X(p[0]) + ' ' + Y(p[0]) + ' ' + X(p[0]) + ' ' + Y(p[0]) + ' ' + ms);
        else for (var u = 1; u < p.length; u++) if (X(p[u]) !== X(p[u - 1]) || Y(p[u]) !== Y(p[u - 1])) L.push('input swipe ' + X(p[u - 1]) + ' ' + Y(p[u - 1]) + ' ' + X(p[u]) + ' ' + Y(p[u]) + ' ' + ms);
      } else if (Ph.method === 'ws') {
        // one swipe from start to end per line, like the old web page's scripts, but slow enough to arrive:
        // 40 ms swipes lost up to a third of a long line; 60-300 ms (by length) lose only the last 20-40 px,
        // and a burst of 108 rows on a 25,000-stroke canvas covered 91% with no line dropped
        if (!moves) { L.push('input swipe ' + X(p[0]) + ' ' + Y(p[0]) + ' ' + X(p[0]) + ' ' + Y(p[0]) + ' ' + TAP_MS); }
        else for (var w = 1; w < p.length; w++) {
          var wl = Math.hypot(X(p[w]) - X(p[w - 1]), Y(p[w]) - Y(p[w - 1]));
          if (wl) L.push('input swipe ' + X(p[w - 1]) + ' ' + Y(p[w - 1]) + ' ' + X(p[w]) + ' ' + Y(p[w]) + ' ' + Math.round(Math.max(60, Math.min(300, 40 + 0.25 * wl))));
        }
      } else if (Ph.method === 'mo' || Ph.method === 'on') {
        if (!moves) { dotRun(X(p[0]), Y(p[0])); return; }
        flushDots();
        (Ph.method === 'on' ? along : aimed)(L, p.map(function (q) { return [X(q), Y(q)]; }), Ph);
      }
      else if (p.length === 1) swipe(p[0], p[0]);
      else for (var j = 1; j < p.length; j++) {
        swipe(p[j - 1], p[j]);
        if (X(p[j - 1]) !== X(p[j]) || Y(p[j - 1]) !== Y(p[j])) swipe(p[j], p[j - 1]);
      }
      L.push(STROKE_END);
    });
    flushDots();
    return sh(withProgress(L, strokes.length, Ph));
  }
  // a short script that draws a line, erases a gap in it, then draws a second line
  function testScript(W, H, Ph) {
    var L = HEAD.concat(['# Tool switch test: pen line, eraser gap, pen line']);
    if (Ph.tx || Ph.ty) toolSwitch(0, L, Ph);
    function go(y, a, b) {
      if (Ph.method === 'fe') fstroke(L, fpts([[a * W - 0.5, y * H - 0.5], [b * W - 0.5, y * H - 0.5]], W, H, Ph), 1, Ph);
      else {
        var ya = Math.round(Ph.ry + Ph.rh * y), xa = Math.round(Ph.rx + Ph.rw * a), xb = Math.round(Ph.rx + Ph.rw * b);
        // drawn like the drawing's lines (HeyTea cuts the end off a stroke otherwise)
        if (Ph.method === 'mo') aimed(L, [[xa, ya], [xb, ya]], Ph);
        else if (Ph.method === 'on') along(L, [[xa, ya], [xb, ya]], Ph);
        else if (Ph.method === 'ws' || Ph.method === 'pl') L.push('input swipe ' + xa + ' ' + ya + ' ' + xb + ' ' + ya + ' 240');
        else L.push('input swipe ' + xa + ' ' + ya + ' ' + xb + ' ' + ya + ' 200', 'input swipe ' + xb + ' ' + ya + ' ' + xa + ' ' + ya + ' 200');
      }
    }
    L.push('echo "pen line 1"'); go(0.3, 0.1, 0.9);
    toolSwitch(1, L, Ph); L.push('echo "eraser gap"'); go(0.3, 0.4, 0.6);
    toolSwitch(0, L, Ph); L.push('echo "pen line 2"'); go(0.6, 0.1, 0.9); L.push('echo done');
    return sh(L);
  }
  // phone time from the script: each sendevent ~6 ms; each input command ~60 ms to start (measured: 98 ms for a
  // 40 ms swipe, 162 ms for a 100 ms one) plus its own duration; plus sleeps
  // seconds one script line takes on the phone (measured: ~60 ms to start an input command plus its own
  // duration, 118 ms per motion event, ~6 ms per sendevent), and whether it is a command
  function cost(l) {
    var m = l.match(/^sleep ([\d.]+)/), sw = l.match(/^input swipe \S+ \S+ \S+ \S+ (\d+)/);
    if (/^sendevent/.test(l)) return [0.006, 1];
    if (sw) return [0.06 + sw[1] / 1000, 1];
    if (/^input/.test(l)) return [0.12, 1];
    if (/^ck /.test(l)) return [0.15, 0];   // checkpoint: one dumpsys window
    return [m ? +m[1] : 0, 0];
  }
  function estimate(text) {
    var sec = 0, calls = 0;
    text.split('\n').forEach(function (l) { var c = cost(l); sec += c[0]; calls += c[1]; });
    return { sec: sec, calls: calls };
  }

  /*
   * What a draw script does around the strokes:
   * - a progress bar, one line redrawn in place (\r ... ESC[K):
   *     ████████████▋░░░░░░░░░░░   52%   31m 05s left   ✏ brush   12,480 / 23,712
   *   with a header first and "✔ Finished in ..." at the end. The bar fills in eighths of a block; progress
   *   is weighted by each command's expected time. Time left starts from the plan's estimate, and after 20 s
   *   and 3% comes from the drawing's own pace, leaving out time spent paused. Colours (256-colour ANSI) are
   *   left out when NO_COLOR is set. The line stays under 80 columns so it never wraps.
   * - checkpoints between strokes (one per bar update), each of which
   *   - saves how far the drawing got and which tool was in use, so "sh draw.sh resume" carries on there
   *     after it was stopped (only for the same script: the file holds the script's id),
   *   - pauses while HeyTea isn't the window in front (a notification shade, a call, another app), and
   *     picks the tool again before carrying on;
   * - keeps the screen on while drawing (stay on while plugged in), and puts the setting back at the end or
   *   when stopped (Ctrl+C), printing how to resume;
   * - vibrates the phone when it is done.
   */
  var STROKE_END = '\u0001', BAR_W = 24, EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'], PROGRESS_FILE = '/sdcard/.heytea-draw-progress';
  var BAR_FN = [
    'T0=$(date +%s); PT=0; START=0; PF=' + PROGRESS_FILE,
    "if [ -z \"$NO_COLOR\" ]; then A=$(printf '\\033[38;5;141m'); G=$(printf '\\033[38;5;238m'); B=$(printf '\\033[1m'); " +
      "C=$(printf '\\033[38;5;80m'); E=$(printf '\\033[38;5;211m'); D=$(printf '\\033[38;5;245m'); OK=$(printf '\\033[38;5;114m'); R=$(printf '\\033[0m'); fi",
    "t() { if [ \"$1\" -ge 3600 ]; then printf '%dh %02dm' $(( $1 / 3600 )) $(( $1 % 3600 / 60 )); elif [ \"$1\" -ge 60 ]; then printf '%dm %02ds' $(( $1 / 60 )) $(( $1 % 60 )); else printf '%ds' \"$1\"; fi; }",
    // bar <per mille done> <filled part> <empty part> <planned seconds left> <tool> <strokes text>
    'bar() { e=$(( $(date +%s) - T0 - PT )); if [ $(( $1 - P0 )) -ge 30 ] && [ "$e" -ge 20 ]; then l=$(( e * (1000 - $1) / ($1 - P0 + 1) )); else l=$4; fi; ' +
      'if [ -n "$HEYTEA_PROGRESS" ]; then echo "@P $1 $l $e $5 $6"; return; fi; ' +
      'if [ "$5" = eraser ]; then tc=$E; ic="◌"; else tc=$B; ic="✏"; fi; ' +
      "printf '\\r  %s%s%s%s%s  %s%4d%%%s   %s%s left%s   %s%s %s%s   %s%s%s\\033[K' " +
      '"$A" "$2" "$G" "$3" "$R" "$B" $(( $1 / 10 )) "$R" "$C" "$(t $l)" "$R" "$tc" "$ic" "$5" "$R" "$D" "$6" "$R"; }',
    // is HeyTea the window in front?
    'front() { dumpsys window 2>/dev/null | grep mCurrentFocus | grep -q com.heytea; }',
    // say <machine word> <text>: a state change, as a machine line for an app or on the bar's line
    "say() { if [ -n \"$HEYTEA_PROGRESS\" ]; then echo \"@$1\"; elif [ -n \"$2\" ]; then printf '\\r  %s%s%s\\033[K' \"$E\" \"$2\" \"$R\"; fi; }",
    // ck <checkpoint> <per mille> <tool>: save progress; wait while paused (/sdcard/.heytea-pause, set by an app)
    // or while HeyTea isn't in front
    'ck() { echo "$ID $1 $2 $3" > $PF; ' +
      'if [ -f /sdcard/.heytea-pause ]; then p0=$(date +%s); say PAUSED "⏸  Paused."; while [ -f /sdcard/.heytea-pause ]; do sleep 1; done; sleep 1; tool_$3; PT=$(( PT + $(date +%s) - p0 )); say RUN; fi; ' +
      'if ! front; then p0=$(date +%s); say WAIT "⏸  Paused: HeyTea is not on screen. Open the sticker canvas to carry on."; ' +
      'while ! front; do sleep 2; done; sleep 1; tool_$3; PT=$(( PT + $(date +%s) - p0 )); say RUN; fi; }',
    'stay=$(settings get global stay_on_while_plugged_in 2>/dev/null); svc power stayon usb 2>/dev/null',
    'restore() { if [ -n "$stay" ] && [ "$stay" != null ]; then settings put global stay_on_while_plugged_in "$stay" 2>/dev/null; else svc power stayon false 2>/dev/null; fi; }',
    "stopped() { restore; [ -n \"$HEYTEA_PROGRESS\" ] && echo @STOPPED; printf '\\n\\n  %sStopped.%s Carry on where it left off with:  adb shell sh /sdcard/draw.sh resume\\n\\n' \"$E\" \"$R\"; exit 130; }",
    'trap stopped INT TERM HUP'
  ];
  function withProgress(L, nStrokes, Ph) {
    var head = HEAD.length, body = L.slice(head), total = 0, i;
    body.forEach(function (l) { total += cost(l)[0]; });
    var step = Math.max(total / 200, 2), next = 0, at = 0, strokes = 0, tool = 'brush', out = [], ck = 0, open = false, hash = 5381;
    function fmtN(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
    function fmtT(s) { s = Math.round(s); return s >= 3600 ? Math.floor(s / 3600) + 'h ' + ('0' + Math.floor(s % 3600 / 60)).slice(-2) + 'm' : s >= 60 ? Math.floor(s / 60) + 'm ' + ('0' + s % 60).slice(-2) + 's' : s + 's'; }
    function rep(c, n) { return new Array(Math.max(0, n) + 1).join(c); }
    function bar(pm) {
      var e8 = Math.round(pm * BAR_W * 8 / 1000), full = Math.floor(e8 / 8), part = EIGHTHS[e8 % 8];
      var filled = rep('█', full) + part, empty = rep('░', BAR_W - full - (part ? 1 : 0));
      return 'bar ' + pm + ' "' + filled + '" "' + empty + '" ' + Math.round(total - at) + ' ' + tool + ' "' + fmtN(strokes) + ' / ' + fmtN(nStrokes) + '"';
    }
    // the commands that pick each tool, for picking it again after a pause or on resume
    function toolFn(name, eraser) { var T = []; toolSwitch(eraser, T, Ph); return 'tool_' + name + '() { ' + T.filter(function (l) { return !/^#/.test(l); }).join('; ') + '; }'; }
    // a checkpoint: close the previous block, save progress, open a block that resume can skip
    function checkpoint() {
      var pm = Math.min(999, Math.floor(1000 * at / (total || 1)));
      if (open) out.push('fi');
      out.push('if [ ' + ck + ' -ge "$START" ]; then', 'ck ' + ck + ' ' + pm + ' ' + tool, bar(pm));
      open = true; ck++;
    }
    out.push("printf '\\n  %sHeyTea sticker drawer%s  %s%s strokes · about %s%s\\n\\n' \"$B\" \"$R\" \"$D\" \"" + fmtN(nStrokes) + '" "' + fmtT(total) + '" "$R"');
    checkpoint();
    for (i = 0; i < body.length; i++) {
      var l = body[i];
      if (l === STROKE_END) { strokes++; if (at >= next) { checkpoint(); next += step; } continue; }
      var tm = /^# Tool: (\w+)/.exec(l);
      if (tm) tool = tm[1] === 'pen' ? 'brush' : 'eraser';
      out.push(l);
      for (var c = 0; c < l.length; c++) hash = ((hash * 33) ^ l.charCodeAt(c)) >>> 0;
      at += cost(l)[0];
    }
    if (open) out.push('fi');
    var pre = [
      'ID=' + hash.toString(36) + '-' + nStrokes,
      toolFn('brush', 0), toolFn('eraser', 1),
      // resume: start at the saved checkpoint of this same script, with the tool it was using
      'if [ "$1" = resume ]; then if [ -f $PF ] && read rid rck rpm rtool < $PF && [ "$rid" = "$ID" ]; then START=$rck; P0=$rpm; ' +
        "printf '\\n  %sResuming at %d%%%s\\n' \"$B\" $(( rpm / 10 )) \"$R\"; tool_$rtool; " +
        "else printf '\\n  Nothing to resume for this drawing: starting from the beginning.\\n'; fi; fi",
      'P0=${P0:-0}'
    ];
    out.push(bar(1000), 'restore; rm -f $PF', "printf '\\n\\n  %s✔ Finished in %s%s\\n\\n' \"$OK\" \"$(t $(( $(date +%s) - T0 )))\" \"$R\"",
      'cmd vibrator_manager synced oneshot 700 >/dev/null 2>&1 || cmd vibrator vibrate 700 >/dev/null 2>&1',
      '[ -n "$HEYTEA_PROGRESS" ] && echo "@DONE $(( $(date +%s) - T0 ))"');
    return L.slice(0, head).concat(BAR_FN, pre, out);
  }

  root.StickerEngine = {
    DEFAULTS: DEFAULTS, PHONE_DEFAULTS: PHONE_DEFAULTS, STYLES: STYLES, isPixel: isPixel, withDefaults: withDefaults, copy: copy,
    grid: grid, px: px, luminance: luminance, adjust: adjust, plan: plan,
    rasterize: rasterize, compare: compare, inkTarget: inkTarget, autoMatch: autoMatch,
    findCanvas: findCanvas, findTools: findTools, toolSize: toolSize, script: script, testScript: testScript, estimate: estimate
  };
})(typeof self !== 'undefined' ? self : typeof module !== 'undefined' ? module.exports : this);
