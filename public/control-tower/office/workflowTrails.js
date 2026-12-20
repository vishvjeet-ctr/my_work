import * as THREE from 'three';

const LINK_COLORS = {
  active: 0x38bdf8,
  waiting: 0xf59e0b,
  failed: 0xef4444,
  completed: 0x10b981,
};

/**
 * Renders glowing directional Bezier curves & data-packet pulses ONLY for real
 * parent/child workflow connections returned by the Control Tower backend.
 */
export function createWorkflowTrailsManager(scene) {
  const group = new THREE.Group();
  group.name = 'WorkflowTrails';
  scene.add(group);

  let activeTrails = [];

  const clearTrails = () => {
    for (const t of activeTrails) {
      t.tubeGeo.dispose();
      t.tubeMat.dispose();
      t.packetGeo?.dispose();
      t.packetMat?.dispose();
      group.remove(t.tubeMesh);
      if (t.packetMesh) group.remove(t.packetMesh);
    }
    activeTrails = [];
  };

  const updateConnections = (connections, stationMap) => {
    clearTrails();
    if (!Array.isArray(connections) || connections.length === 0) return;

    connections.forEach((conn, idx) => {
      const fromRig = stationMap.get(conn.fromAgentId);
      const toRig = stationMap.get(conn.toAgentId);
      if (!fromRig || !toRig || fromRig === toRig) return;

      const start = fromRig.deskWorldAnchor.clone().add(new THREE.Vector3(0, 0.45, 0));
      const end = toRig.deskWorldAnchor.clone().add(new THREE.Vector3(0, 0.45, 0));
      const mid = start.clone().lerp(end, 0.5);
      mid.y += 1.6 + (idx % 3) * 0.45;

      const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      const color = LINK_COLORS[conn.state] ?? LINK_COLORS.completed;
      const tubeGeo = new THREE.TubeGeometry(curve, 24, conn.state === 'active' ? 0.045 : 0.028, 6, false);
      const tubeMat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: conn.state === 'completed' ? 0.35 : 0.85,
      });
      const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);
      group.add(tubeMesh);

      let packetGeo = null;
      let packetMat = null;
      let packetMesh = null;
      if (conn.state === 'active' || conn.state === 'waiting') {
        packetGeo = new THREE.SphereGeometry(0.10, 10, 10);
        packetMat = new THREE.MeshBasicMaterial({ color });
        packetMesh = new THREE.Mesh(packetGeo, packetMat);
        group.add(packetMesh);
      }

      activeTrails.push({
        curve,
        state: conn.state,
        phase: (idx * 0.27) % 1,
        tubeGeo,
        tubeMat,
        tubeMesh,
        packetGeo,
        packetMat,
        packetMesh,
      });
    });
  };

  const tick = (deltaSec, animateMotion = true) => {
    if (!animateMotion) return;
    for (const t of activeTrails) {
      if (t.packetMesh) {
        t.phase = (t.phase + deltaSec * (t.state === 'active' ? 0.55 : 0.2)) % 1;
        t.curve.getPoint(t.phase, t.packetMesh.position);
      }
    }
  };

  return {
    updateConnections,
    tick,
    dispose: clearTrails,
  };
}
