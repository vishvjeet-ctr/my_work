/**
 * Spatial department zones & dynamic workstation planner for the 3D Virtual HQ.
 * Automatically places both current (12) and any future registered agents without frontend edits.
 */
export const DEPARTMENT_ZONES = {
  research: {
    id: 'research',
    title: 'Research Dept',
    accent: '#38bdf8',
    center: { x: -11.5, z: -7.5 },
    size: { w: 12.5, d: 9.5 },
    cameraPreset: { pos: [-11.5, 11.5, 6.0], target: [-11.5, 1.0, -7.5] },
    facingYaw: 0,
  },
  creative: {
    id: 'creative',
    title: 'Creative Studio',
    accent: '#a78bfa',
    center: { x: 1.5, z: -7.5 },
    size: { w: 10.5, d: 9.5 },
    cameraPreset: { pos: [1.5, 11.0, 5.5], target: [1.5, 1.0, -7.5] },
    facingYaw: 0,
  },
  operations: {
    id: 'operations',
    title: 'Operations & Infra',
    accent: '#2dd4bf',
    center: { x: 13.0, z: -7.5 },
    size: { w: 9.5, d: 9.5 },
    cameraPreset: { pos: [13.0, 11.0, 5.5], target: [13.0, 1.0, -7.5] },
    facingYaw: -Math.PI * 0.15,
  },
  production: {
    id: 'production',
    title: 'Media Production',
    accent: '#f59e0b',
    center: { x: -6.5, z: 6.2 },
    size: { w: 20.5, d: 10.5 },
    cameraPreset: { pos: [-6.5, 12.5, 18.5], target: [-6.5, 1.0, 6.2] },
    facingYaw: Math.PI,
  },
  distribution: {
    id: 'distribution',
    title: 'Distribution & Gates',
    accent: '#10b981',
    center: { x: 11.5, z: 6.2 },
    size: { w: 12.5, d: 10.5 },
    cameraPreset: { pos: [11.5, 11.5, 17.5], target: [11.5, 1.0, 6.2] },
    facingYaw: Math.PI,
  },
};

export const OVERVIEW_CAMERA = {
  pos: [24.0, 21.0, 24.5],
  target: [0.5, 1.0, -0.5],
};

/**
 * Computes deterministic non-overlapping workstation transforms inside an agent's department zone.
 */
export function computeWorkstationPlacements(employees) {
  const byDept = new Map();
  for (const emp of employees) {
    const deptId = DEPARTMENT_ZONES[emp.department] ? emp.department : 'operations';
    if (!byDept.has(deptId)) byDept.set(deptId, []);
    byDept.get(deptId).push(emp);
  }

  const placements = new Map();
  for (const [deptId, list] of byDept.entries()) {
    const zone = DEPARTMENT_ZONES[deptId] || DEPARTMENT_ZONES.operations;
    const cols = deptId === 'production' ? 3 : 2;
    const spacingX = 4.2;
    const spacingZ = 3.8;
    const rows = Math.ceil(list.length / cols);

    list.forEach((emp, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const colsInThisRow = Math.min(cols, list.length - row * cols);
      const offsetX = (col - (colsInThisRow - 1) / 2) * spacingX;
      const offsetZ = (row - (rows - 1) / 2) * spacingZ;
      placements.set(emp.agentId, {
        x: zone.center.x + offsetX,
        y: 0,
        z: zone.center.z + offsetZ,
        yaw: zone.facingYaw,
        deptZone: zone,
      });
    });
  }

  return placements;
}
