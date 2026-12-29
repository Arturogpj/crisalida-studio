// Morpho · the face net: the points Morpho follows a face with, as thin gold lines on the picture. Only to look at, never in the finished video.
export const ONE = 20000;                       // the clip's points come as whole numbers, each 1/20000 of the picture
const STEPS = 6;                                // lines of about the same strength are drawn together

// faces: for each one 468 points of three numbers (across, down, how much it looks at the camera). place(x, y) -> dots on the canvas. shown: 0..1, how far the net has spread.
export function drawNet(canvas, faces, lines, place, shown = 1) {
  const g = canvas.getContext('2d'), k = canvas.width / (canvas.clientWidth || canvas.width);
  g.clearRect(0, 0, canvas.width, canvas.height);
  if (!lines) return;
  g.globalCompositeOperation = 'lighter';
  g.lineCap = 'round';
  for (const p of faces) {
    const n = p.length / 3, X = new Float32Array(n), Y = new Float32Array(n), A = new Float32Array(n);
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (let i = 0; i < n; i++) {
      const [x, y] = place(p[i * 3], p[i * 3 + 1]);
      X[i] = x * k; Y[i] = y * k;
      x0 = Math.min(x0, X[i]); x1 = Math.max(x1, X[i]); y0 = Math.min(y0, Y[i]); y1 = Math.max(y1, Y[i]);
    }
    const size = Math.max(x1 - x0, y1 - y0), wide = Math.min(Math.max(size / k / 520, .5), 1.5) * k, soft = Math.min(Math.max((size / k - 60) / 240, .35), 1);
    for (let i = 0; i < n; i++) {               // it starts at the tip of the nose (point 4) and runs over the face; the front of the wave shines
      const far = Math.hypot(X[i] - X[4], Y[i] - Y[4]) / size, at = shown * 1.15 - far;
      const wave = shown < 1 ? Math.max(0, 1 - Math.abs(at - .06) / .10) * .9 : 0;
      A[i] = p[i * 3 + 2] < .04 ? 0 : (Math.min(Math.max(at / .08, 0), 1) * (.24 + .42 * p[i * 3 + 2]) + wave) * soft;
    }
    const paths = Array.from({ length: STEPS }, () => new Path2D());
    for (let i = 0; i < lines.length; i += 2) {
      const a = lines[i], b = lines[i + 1];
      if (!A[a] || !A[b]) continue;
      const s = Math.min(Math.round((A[a] + A[b]) / 2 * STEPS), STEPS) - 1;
      if (s < 0) continue;
      paths[s].moveTo(X[a], Y[a]); paths[s].lineTo(X[b], Y[b]);
    }
    paths.forEach((path, s) => {
      const strong = (s + 1) / STEPS;
      g.strokeStyle = `rgba(226, 178, 84, ${.13 * strong})`; g.lineWidth = 5 * wide; g.stroke(path);      // the glow
      g.strokeStyle = `rgba(250, 214, 130, ${.95 * strong})`; g.lineWidth = .9 * wide; g.stroke(path);
    });
    for (let i = 0; i < n; i++) {
      if (!A[i]) continue;
      g.fillStyle = `rgba(255, 232, 178, ${Math.min(A[i] * 1.7, 1)})`;
      g.beginPath(); g.arc(X[i], Y[i], 1.35 * wide, 0, 7); g.fill();
    }
  }
  g.globalCompositeOperation = 'source-over';
}

export function fitCanvas(canvas, w, h) {
  const k = window.devicePixelRatio || 1, W = Math.max(Math.round(w * k), 1), H = Math.max(Math.round(h * k), 1);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
}
