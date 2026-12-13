import current from "./current.glsl?raw";
import skySource from "./sky.glsl?raw";
import starSource from "./stars.glsl?raw";

export const duration = 3600;

export function createScene(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, mark: SVGSVGElement) {
  const sweep = mark.querySelector("path:last-child") as SVGPathElement;
  function program(vertex: string, fragment: string) {
    const pass = gl.createProgram();
    if (!pass) throw new Error("Launch program unavailable");
    for (const [kind, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(kind);
      if (!shader) throw new Error("Launch shader unavailable");
      gl.shaderSource(shader, source.replace('#include "current.glsl"', current));
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw new Error(gl.getShaderInfoLog(shader) ?? "Launch shader");
      gl.attachShader(pass, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(pass);
    if (!gl.getProgramParameter(pass, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pass) ?? "Launch program");
    const uniforms = new Map<string, WebGLUniformLocation | null>();
    for (let i = 0; i < gl.getProgramParameter(pass, gl.ACTIVE_UNIFORMS); i++) {
      const uniform = gl.getActiveUniform(pass, i);
      if (uniform) uniforms.set(uniform.name, gl.getUniformLocation(pass, uniform.name));
    }
    return (values: Record<string, number>) => {
      gl.useProgram(pass);
      gl.uniform2f(uniforms.get("size") ?? null, canvas.width, canvas.height);
      for (const [name, value] of Object.entries(values)) {
        const location = uniforms.get(name);
        if (location) gl.uniform1f(location, value);
      }
    };
  }

  const sky = program(
    `#version 300 es
    void main() {
      vec2 pos = vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2));
      gl_Position = vec4(pos*2.-1.,0.,1.);
    }`,
    skySource,
  );
  const infall = program(
    starSource,
    `#version 300 es
    precision highp float;
    in vec3 light;
    in float side;
    out vec4 pixel;
    void main() { pixel = vec4(light*exp(-side*side*5.),0.); }
    `,
  );

  // Repeatable noise keeps the particle paths and frozen frames identical on replay.
  let seed = 582631;
  const field = Uint8Array.from({ length: 256 * 256 * 4 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  });
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, field);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  function smooth(from: number, to: number, time: number) {
    const x = Math.max(0, Math.min(1, (time - from) / (to - from)));
    return x * x * (3 - 2 * x);
  }

  let scale = 1,
    unit = 1,
    endRadius = 1;
  function resize() {
    // Bound fill rate on high-DPI and large displays.
    scale = Math.min(devicePixelRatio, 2, 1920 / innerWidth, 1920 / innerHeight);
    canvas.width = Math.round(innerWidth * scale);
    canvas.height = Math.round(innerHeight * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    unit = Math.min(canvas.height, canvas.width * 0.86);
    endRadius = Math.min(canvas.height * 0.086, canvas.width * 0.134);
  }

  function draw(t: number) {
    const expand = smooth(0, 0.77, t);
    const pull = smooth(1.36, 2.1, t);
    const settle = smooth(1.48, 1.99, t);
    const radius =
      unit * (0.091 + 0.109 * expand - 0.017 * smooth(0.79, 1.46, t)) * (1 - pull) +
      endRadius * pull * (1 - 0.058 * Math.exp(-(((t - 2.05) / 0.098) ** 2)));
    // A short crouch and a ballistic arc, with a smaller rebound on contact.
    const pulse = (at: number, width: number) => Math.exp(-(((t - at) / width) ** 2));
    const flight = Math.max(0, Math.min(1, (t - 2.36) / 0.44));
    const arc = 4 * flight * (1 - flight);
    const roll = -0.064 * pulse(2.33, 0.079) + 0.138 * arc - 0.03 * pulse(2.855, 0.062);
    const squash =
      1 +
      0.105 * pulse(2.335, 0.052) -
      0.064 * pulse(2.412, 0.056) +
      0.086 * pulse(2.822, 0.046) -
      0.028 * pulse(2.916, 0.048);
    const tile = smooth(2.52, 2.804, t);
    const tilt = -0.093 + 0.4 * smooth(0, 1.48, t) + 0.062 * pull + 0.073 * Math.sin(pull * Math.PI) + roll;
    const lift = endRadius * (0.67 * smooth(1.48, 2.26, t) + 0.79 * arc + 1 / squash - 1 + 0.072 * pulse(2.935, 0.064));
    const scene = { t, radius, tilt, lift, settle, squash, tile, roll };
    sky(scene);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (settle < 1) {
      infall(scene);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 10, 12800);
      gl.disable(gl.BLEND);
    }

    const appear = smooth(2.59, 2.935, t);
    mark.style.marginTop = (endRadius * 0.29 * (1 - appear)) / scale + "px";
    mark.style.opacity = String(appear);
    sweep.style.clipPath = "inset(0 " + 100 * (1 - smooth(2.77, 3.07, t)) + "% 0 0)";
  }

  return { draw, resize };
}
