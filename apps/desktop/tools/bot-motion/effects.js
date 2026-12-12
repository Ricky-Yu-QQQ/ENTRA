// Screen-space accents stay readable even as the head tilts.
export function accents(canvas, state, t, color) {
  const c = canvas.getContext('2d');
  const scale = canvas.width / 500;
  c.setTransform(scale, 0, 0, scale, 0, 0);
  c.clearRect(0, 0, 500, 500);
  c.strokeStyle = c.fillStyle = color;
  c.lineWidth = 5;
  c.lineCap = 'round';
  function local(x, y, s, a, draw) {
    c.save();
    c.translate(x, y);
    c.scale(s, s);
    c.rotate(a);
    draw();
    c.restore();
  }
  switch (state) {
    case 'listening':
      for (let i = 0; i < 4; i++) {
        const x = 438 + i * 12,
          h = 5 + 18 * (0.5 + 0.5 * Math.sin(t * 8 - i * 1.8));
        c.beginPath();
        c.moveTo(x, 190 - h);
        c.lineTo(x, 190 + h);
        c.stroke();
      }
      break;
    case 'thinking':
      for (let i = 0; i < 3; i++) {
        c.beginPath();
        c.arc(411 + 24 * i, 135 - i * 7 - 6 * Math.sin(t * 5 - i), 5 + i * 1.3, 0, Math.PI * 2);
        c.fill();
      }
      break;
    case 'waiting':
      local(440, 138, 1 + 0.09 * Math.sin(t * 4), 0.27, () => {
        c.stroke(new Path2D('M-12 -11 C-11 -31 15 -28 13 -11 C12 -3 0 -3 0 6 M0 16 L0 17'));
      });
      break;
    case 'working':
      local(52, 130 + 4 * Math.sin(t * 6), 1, -0.19, () => {
        c.stroke(new Path2D('M-14 -9 l-11 9 11 9 M14 -9 l11 9 -11 9 M-5 14 L5 -14'));
      });
      break;
    case 'sleep':
      for (let i = 0; i < 3; i++) {
        const u = (t * 0.45 + i / 3) % 1;
        local(388 + 78 * u, 164 - 79 * u, 0.4 + u, 0.25 * Math.cos(6 * u), () => {
          c.globalAlpha = Math.sin(u * Math.PI);
          c.lineJoin = 'round';
          c.stroke(new Path2D('M-9 -9 H9 L-9 9 H9'));
        });
      }
      break;
    case 'success':
      for (let i = 0; i < 12; i++) {
        const u = Math.min(1, Math.max(0, ((t % 2.45) - 0.2 - (i % 3) * 0.07) / 1.27));
        const a = ((i + 0.5) * Math.PI) / 12;
        local(
          250 + Math.cos(a) * (140 + 105 * u),
          250 - Math.sin(a) * (160 + 175 * u) + 162 * u * u,
          (i % 3 === 0 ? 1.25 : 0.73) * Math.sin(Math.PI * u),
          3 * u + i,
          () => {
            c.fillStyle = ['#ff9e22', '#ffa2a4', '#5b78fe', '#62c898'][i % 4];
            c.fill(new Path2D('M0 -18 Q2 -2 13 0 Q2 2 0 18 Q-2 2 -13 0 Q-2 -2 0 -18'));
          },
        );
      }
      break;
  }
}
