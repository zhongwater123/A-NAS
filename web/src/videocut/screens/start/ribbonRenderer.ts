// Draws one of the start page's ribbons: a band of photos that comes in from
// the window's edge, turns beside the title and goes off behind itself. The
// band stays where it is and only the photos slide along it, so a frame is one
// draw call with a new shift.

export const PHOTOS = 6;
// Seconds a photo takes to reach the place of the next one.
const STEP = 7;

// The band's course in the box of the v1.12 artwork (left-ribbon.webp and
// right-ribbon.webp, 1536 × 1590), read off its photos' edges: x, top, bottom
// and light at every half photo from FIRST. It begins outside the box and has
// faded out at its end, so the photo leaving there can come in again.
const WIDTH = 1536;
const HEIGHT = 1590;
const FIRST = -0.5;
type Point = readonly [x: number, top: number, bottom: number, light: number];
export const COURSES = {
  left: [
    [-183, 343, 851, 0.6],
    [280, 541, 1082, 0.8],
    [741, 782, 1275, 1],
    [1114, 842, 1286, 1],
    [1333, 808, 1160, 1],
    [1422, 767, 1060, 0.92],
    [1425, 712, 975, 0.82],
    [1364, 614, 868, 0.76],
    [1255, 539, 809, 0.7],
    [1104, 495, 738, 0.54],
    [920, 475, 699, 0.4],
    [720, 427, 626, 0.35],
    [523, 380, 545, 0.32],
  ],
  right: [
    [1721, 747, 1250, 0.6],
    [1256, 512, 1050, 0.8],
    [793, 315, 807, 1],
    [420, 304, 749, 1],
    [204, 429, 770, 1],
    [116, 530, 833, 0.92],
    [112, 632, 893, 0.82],
    [172, 725, 975, 0.76],
    [281, 783, 1051, 0.7],
    [432, 852, 1097, 0.54],
    [616, 891, 1115, 0.4],
    [816, 964, 1162, 0.35],
    [1014, 1046, 1211, 0.32],
  ],
} as const satisfies Record<string, readonly Point[]>;
export type Side = keyof typeof COURSES;

// A smooth curve through the points (Catmull-Rom), at `at` points from the first.
export function along(points: readonly Point[], at: number): Point {
  const i = Math.min(Math.floor(at), points.length - 2);
  const t = at - i;
  const [a, b, c, d] = [
    points[Math.max(i - 1, 0)],
    points[i],
    points[i + 1],
    points[Math.min(i + 2, points.length - 1)],
  ];
  const mix = (k: 0 | 1 | 2 | 3) =>
    b[k] +
    0.5 * t * (c[k] - a[k] + t * (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k] + t * (3 * (b[k] - c[k]) + d[k] - a[k])));
  return [mix(0), mix(1), mix(2), mix(3)];
}

// Cuts between two points of the course, and how far the band reaches past the
// photos' edges, where the shader softens them.
const CUTS = 20;
const MARGIN = 0.02;

// One triangle strip of x, y, place along the band, place across it and light.
// It starts at the far end, so the near half is painted over it.
export function bandMesh(side: Side): Float32Array {
  const points: readonly Point[] = COURSES[side];
  const rows = (points.length - 1) * CUTS;
  const mesh: number[] = [];
  for (let row = rows; row >= 0; row--) {
    const at = row / CUTS;
    const [x, top, bottom, light] = along(points, at);
    for (const v of [-MARGIN, 1 + MARGIN]) {
      const y = top + (bottom - top) * v;
      mesh.push((x / WIDTH) * 2 - 1, 1 - (y / HEIGHT) * 2, FIRST + at / 2, v, light);
    }
  }
  return new Float32Array(mesh);
}

const vertexSource = `#version 300 es
layout(location = 0) in vec2 position;
layout(location = 1) in vec3 band;
out vec3 vBand;
void main() { vBand = band; gl_Position = vec4(position, 0., 1.); }`;

// Lengths are in heights of the band: a photo is 1.6 wide, and 1.7 with its gap.
const fragmentSource = `#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray uPhotos;
uniform float uShift, uMirror;
in vec3 vBand;
out vec4 color;
const float PITCH = 1.7, PHOTO = 1.6, ROUND = .035, COUNT = ${PHOTOS}., END = ${FIRST + (COURSES.left.length - 1) / 2};
void main() {
  float p = vBand.x - uShift, v = vBand.y;
  float index = floor(p), x = (p - index - .5) * PITCH;
  // The slopes come from p, which does not jump from one photo to the next.
  vec2 slope = vec2(fwidth(p) * PITCH, fwidth(v));
  vec2 q = abs(vec2(x, v - .5)) - vec2(PHOTO * .5, .5) + ROUND;
  float outside = length(max(q, 0.)) + min(max(q.x, q.y), 0.) - ROUND;
  float cover = 1. - smoothstep(-.75, .75, outside / (q.x > q.y ? slope.x : slope.y));
  vec2 place = vec2(p * PITCH / PHOTO, v);
  vec3 photo = textureGrad(uPhotos, vec3(uMirror * x / PHOTO + .5, v, mod(index, COUNT)), dFdx(place), dFdy(place)).rgb;
  float fade = clamp((END - vBand.x) / .9, 0., 1.);
  color = vec4(photo * vBand.z, 1.) * cover * fade;
}`;

function buildProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertexSource],
    [gl.FRAGMENT_SHADER, fragmentSource],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    // Freed with the program.
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : null;
}

export interface RibbonRenderer {
  draw(shift: number): void;
  free(): void;
}

// photos holds the band's photos one under another. Null when the browser
// cannot draw them, or only without the graphics card.
export function createRibbonRenderer(
  canvas: HTMLCanvasElement,
  side: Side,
  photos: HTMLImageElement,
): RibbonRenderer | null {
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    depth: false,
    // Drawn by the processor, two moving ribbons would keep it busy all the time.
    failIfMajorPerformanceCaveat: true,
    // The dock's previews and the desktop's pictures read the canvas between
    // frames, when it would be blank (desktop/windowSnapshot.ts, desktopPicture.ts).
    preserveDrawingBuffer: true,
  });
  const program = gl && buildProgram(gl);
  if (!gl || !program) return null;

  const mesh = bandMesh(side);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 20, 8);

  const texture = gl.createTexture();
  const { naturalWidth: width, naturalHeight: height } = photos;
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGB8, width, height / PHOTOS, PHOTOS, 0, gl.RGB, gl.UNSIGNED_BYTE, photos);
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  // Photos are squeezed sideways where the band turns; without this they blur there.
  const sharp = gl.getExtension("EXT_texture_filter_anisotropic");
  if (sharp) gl.texParameteri(gl.TEXTURE_2D_ARRAY, sharp.TEXTURE_MAX_ANISOTROPY_EXT, 4);

  // biome-ignore lint/correctness/useHookAtTopLevel: a WebGL call, not a hook
  gl.useProgram(program);
  // The right band runs leftwards: its photos are turned round to face the reader in front.
  gl.uniform1f(gl.getUniformLocation(program, "uMirror"), side === "left" ? 1 : -1);
  const uShift = gl.getUniformLocation(program, "uShift");
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  return {
    draw(shift) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(uShift, shift);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, mesh.length / 5);
    },
    free() {
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}

// runRibbon keeps the ribbon moving while it can be seen: a minimized window,
// a page scrolled past it and a hidden tab draw nothing. With reduced motion
// it draws the ribbon once and leaves it still.
export function runRibbon(canvas: HTMLCanvasElement, renderer: RibbonRenderer): () => void {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let shift = 0;
  let last = 0;
  let frame = 0;
  let seen = false;

  const tick = (now: number) => {
    // A frame long after the last, as when the tab was hidden, goes on from where it was.
    shift = (shift + Math.min((now - last) / 1000, 0.1) / STEP) % PHOTOS;
    last = now;
    renderer.draw(shift);
    frame = requestAnimationFrame(tick);
  };
  const update = () => {
    cancelAnimationFrame(frame);
    if (!seen || reduced.matches) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };
  const sizes = new ResizeObserver(() => {
    const scale = Math.min(window.devicePixelRatio, 2);
    // A minimized window has no size; the size it had is kept.
    if (!canvas.clientWidth) return;
    canvas.width = Math.round(canvas.clientWidth * scale);
    canvas.height = Math.round(canvas.clientHeight * scale);
    renderer.draw(shift);
  });
  const sight = new IntersectionObserver((entries) => {
    seen = entries[entries.length - 1].isIntersecting;
    update();
  });
  sizes.observe(canvas);
  sight.observe(canvas);
  reduced.addEventListener("change", update);
  return () => {
    cancelAnimationFrame(frame);
    sizes.disconnect();
    sight.disconnect();
    reduced.removeEventListener("change", update);
  };
}
