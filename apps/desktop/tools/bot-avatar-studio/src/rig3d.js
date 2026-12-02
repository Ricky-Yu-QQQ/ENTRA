import { CX, CY } from './shapes.js';

export function projectSpherePoint(lon, lat, radius, yaw, pitch) {
  const x0 = Math.sin(lon) * Math.cos(lat);
  const y0 = Math.sin(lat);
  const z0 = Math.cos(lon) * Math.cos(lat);

  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const x1 = x0 * cy + z0 * sy;
  const z1 = -x0 * sy + z0 * cy;

  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const y2 = y0 * cp + z1 * sp;
  const z2 = -y0 * sp + z1 * cp;

  return {
    x: CX + x1 * radius,
    y: CY + y2 * radius,
    z: z2,
    scaleX: Math.max(0.28, z2)
  };
}
