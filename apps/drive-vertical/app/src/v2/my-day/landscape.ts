// The My Day masthead: a misty forest at sunrise, drawn once per width onto a canvas.
// Ported from the design handover (#452, assets/landscape.js). Deterministic: the same
// seed draws the same hills. The fade behind the greeting is CSS, so dark mode can use
// its own surface colour.
const W = 1420;
const H = 270;
const SCALE = 1.6;

type Stop = [number, string];
type Point = [number, number];

export function paintLandscape(el: HTMLCanvasElement) {
  const c = el.getContext('2d');
  if (!c || !el.offsetWidth) return;
  el.width = W * SCALE;
  el.height = H * SCALE;
  c.scale(SCALE, SCALE);
  let seed = 21;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const grad = (x: number, y: number, X: number, Y: number, stops: Stop[]) => {
    const g = c.createLinearGradient(x, y, X, Y);
    stops.forEach(([p, s]) => g.addColorStop(p, s));
    return g;
  };
  const fill = (style: string | CanvasGradient) => {
    c.fillStyle = style;
    c.fillRect(0, 0, W, H);
  };
  fill(
    grad(0, 0, 0, H, [
      [0, '#e3eeeb'],
      [0.45, '#fbedd5'],
      [0.72, '#f8deb4'],
      [1, '#fcf5e6'],
    ]),
  );
  const [sx, sy] = [1054, 92];
  const glow = c.createRadialGradient(sx, sy, 19, sx, sy, 214);
  glow.addColorStop(0, '#ffe7b0');
  glow.addColorStop(1, '#fff2dc00');
  fill(glow);
  // The canvas stretches to its box, so draw the sun wider by the box's aspect to keep it round.
  c.beginPath();
  c.ellipse(sx, sy, (((44 * el.offsetHeight) / H) * W) / el.offsetWidth, 44, 0, 0, 7);
  c.fillStyle = '#fff9de';
  c.fill();
  for (let n = 0; n < 75; n++) {
    const x = 380 + rand() * 1100;
    const y = 14 + rand() * 123;
    c.fillStyle = 'rgba(255,255,255,' + rand() * 0.16 + ')';
    c.beginPath();
    c.ellipse(x, y, rand() * 150, rand() * 2.5, -0.05, 0, 7);
    c.fill();
  }
  function tree(x: number, y: number, h: number, col: string) {
    const w = h * (0.12 + rand() * 0.08);
    c!.fillStyle = col;
    c!.beginPath();
    c!.moveTo(x, y - h);
    c!.lineTo(x + h * 0.012, y);
    c!.lineTo(x - h * 0.012, y);
    c!.fill();
    for (let r = 0; r < 2; r++) {
      const dir = r ? 1 : -1;
      c!.beginPath();
      c!.moveTo(x, y - h);
      const count = h < 25 ? 8 : 24;
      for (let j = 1; j <= count; j++) {
        const t = j / count;
        const b = w * t * (0.55 + rand() * 0.6);
        const a = y - h + t * h * 0.89;
        c!.lineTo(x + b * dir, a + rand() * h * 0.04);
        if (h > 30) {
          c!.lineTo(x + b * dir * 0.76, a - h * 0.02);
          c!.lineTo(x + b * dir * 0.93, a + h * 0.01);
        }
        c!.lineTo(x + b * dir * 0.37, a - h * 0.045);
      }
      c!.lineTo(x, y - h * 0.09);
      c!.fill();
    }
  }
  function ridge(points: Point[], col: string, end: string, wood = 0, rough = 1) {
    const heights: number[] = [];
    let k = 0;
    let wiggle = 0;
    c!.beginPath();
    c!.moveTo(0, H);
    for (let x = 0; x <= W; x++) {
      if (x > points[k + 1]![0]) k++;
      const [a, b] = points[k]!;
      const [u, v] = points[k + 1]!;
      wiggle = wiggle * 0.91 + (rand() - 0.5) * rough * 2;
      const y = b + ((v - b) * (x - a)) / (u - a) + wiggle + Math.sin(x * 0.066) * rough * 1.2 + Math.cos(x * 0.17) * rough;
      c!.lineTo(x, y);
      heights.push(y);
    }
    c!.lineTo(W, H);
    c!.closePath();
    c!.fillStyle = grad(0, 95, 0, H, [
      [0, col],
      [1, end],
    ]);
    c!.fill();
    if (wood)
      for (let x = 490; x < W; x += 1 + rand() * wood * 0.14) {
        const y = heights[x | 0]!;
        const h = wood * (0.16 + rand() * 0.9);
        tree(x, y + h * 0.17, h, col);
      }
  }
  // prettier-ignore
  {
  ridge([[0,140],[550,80],[650,117],[710,102],[805,131],[865,112],[922,125],[961,105],[1003,125],[1067,144],[1178,100],[1237,119],[1330,54],[1420,63]],'#d3d5c9','#f7e8d1',0,1.3)
  ridge([[0,168],[542,155],[673,115],[790,150],[826,138],[933,172],[1023,145],[1118,164],[1250,96],[1302,105],[1420,61]],'#a8bdb4','#e8e4d0',0,1.15)
  ridge([[0,182],[470,120],[620,145],[708,131],[886,177],[927,173],[1039,213],[1197,158],[1298,132],[1420,124]],'#93b1a6','#dae0ce',5)
  ridge([[0,260],[539,220],[700,194],[825,214],[973,183],[1046,178],[1123,153],[1186,159],[1339,87],[1420,99]],'#739a90','#cddacd',8)
  fill(grad(0,153,0,247,[[0,'#fff3dc00'],[.59,'#fffae674'],[1,'#fdf9e800']]))
  ridge([[0,256],[512,224],[647,183],[696,190],[754,185],[846,225],[955,243],[1063,260],[1220,214],[1420,150]],'#629184','#a5bfb0',12)
  ridge([[0,350],[760,287],[904,271],[1004,243],[1112,218],[1167,210],[1274,166],[1358,167],[1420,135]],'#47786b','#749789',20)
  ridge([[0,345],[925,321],[1100,266],[1222,244],[1356,187],[1420,196]],'#295c50','#477567',37)
  }
  for (let x = 1110; x < 1440; x += 5 + rand() * 13) {
    const p = (x - 1110) / 310;
    tree(x, 307 - p * 65, 17 + p * (30 + rand() * 74), '#24584b');
  }
  const tall: [number, number, number][] = [
    [1217, 298, 80],
    [1294, 287, 125],
    [1322, 297, 100],
    [1377, 279, 174],
    [1412, 270, 131],
  ];
  for (const [x, y, h] of tall) tree(x, y, h, '#17493f');
  const birds: [number, number, number][] = [
    [876, 70, 7],
    [905, 54, 10],
    [932, 62, 6],
    [853, 50, 5],
  ];
  for (const [x, y, s] of birds) {
    c.beginPath();
    c.moveTo(x - s, y - 3);
    c.quadraticCurveTo(x - 3, y - 3, x, y + 1);
    c.quadraticCurveTo(x + 2, y - 2, x + s, y - 4);
    c.strokeStyle = '#4b6459';
    c.lineWidth = 1.45;
    c.stroke();
  }
  // Film grain, stronger to the right where the trees are.
  const pixels = c.getImageData(0, 0, el.width, el.height);
  const z = pixels.data;
  for (let j = 0; j < z.length; j += 4) {
    const noise = (rand() + rand() - 1) * (2 + (((j / 4) % el.width) / el.width) * 15);
    z[j]! += noise;
    z[j + 1]! += noise;
    z[j + 2]! += noise;
  }
  c.putImageData(pixels, 0, 0);
}
