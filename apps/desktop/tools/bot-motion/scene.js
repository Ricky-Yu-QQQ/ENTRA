import * as T from 'three';
import { group, eyes, accessories } from './parts.js';
import { coat } from './coat.js';

export function makeScene(canvas, compact = false) {
  const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-1.78, 1.78, 1.78, -1.78, 0.01, 20);
  camera.position.z = 7;
  const rig = group(scene);
  const head = group(rig);
  const small = matchMedia('(max-width: 720px)').matches;
  const gl = renderer.getContext();
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const software = debug && /SwiftShader|llvmpipe/i.test(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL));
  const body = group(head);
  const fur = coat(body, compact ? (software ? 8200 : 36000) : software ? 20000 : small ? 54000 : 98000, software);
  const face = eyes(body);
  const gear = accessories(head);
  return {
    software,
    maxPixels: software ? 630 : 1280,
    draw(look, pose, size, partOnly = false) {
      body.visible = !partOnly;
      if (canvas.width !== size || canvas.height !== size) renderer.setSize(size, size, false);
      rig.position.set(pose.x, pose.y, 0);
      rig.rotation.z = pose.tilt;
      rig.scale.set(pose.sx, pose.sy, 1);
      head.rotation.set(pose.pitch, pose.yaw, 0, 'XYZ');
      fur(look, pose, size);
      face(look, pose);
      gear(look, pose);
      renderer.render(scene, camera);
    },
  };
}
