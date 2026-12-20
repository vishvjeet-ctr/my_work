import * as THREE from 'three';
import { DEPARTMENT_ZONES } from './officeLayout.js';

function createSignTexture(title, subtitle, accentHex) {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 140;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#0c1320';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);

  ctx.fillStyle = accentHex;
  ctx.fillRect(4, 4, 12, canvas.height - 8);

  ctx.font = '700 38px Inter, system-ui, sans-serif';
  ctx.fillStyle = '#f8fafc';
  ctx.textBaseline = 'middle';
  ctx.fillText(title.toUpperCase(), 34, 52);

  ctx.font = '500 22px ui-monospace, Menlo, monospace';
  ctx.fillStyle = '#94a3b8';
  ctx.fillText(subtitle, 34, 100);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function createWallScreenTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 440;
  const ctx = canvas.getContext('2d');
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;

  const draw = (topMetrics = {}, recentEvents = []) => {
    ctx.fillStyle = '#070c14';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 4;
    ctx.strokeRect(6, 6, canvas.width - 12, canvas.height - 12);

    ctx.fillStyle = '#38bdf8';
    ctx.font = '700 28px ui-monospace, monospace';
    ctx.fillText('AI AGENT HQ // LIVE WORKFLOW TELEMETRY', 34, 48);

    const status = topMetrics.systemHealth || 'OPERATIONAL';
    ctx.fillStyle =
      status === 'OPERATIONAL' ? '#10b981' : status === 'DEGRADED' ? '#f59e0b' : '#ef4444';
    ctx.font = '700 24px ui-monospace, monospace';
    ctx.fillText(`STATUS: ${status}`, 690, 48);

    // Real KPI tiles on office wall display
    const cards = [
      ['ACTIVE AGENTS', `${topMetrics.activeAgents ?? 0} / ${topMetrics.configuredAgents ?? 0}`],
      ['RUNNING WORKFLOWS', `${topMetrics.runningWorkflows ?? 0}`],
      ['PENDING APPROVALS', `${topMetrics.pendingApprovals ?? 0}`],
      ['TODAY SPEND', `$${Number(topMetrics.todayActualSpendUsd ?? 0).toFixed(4)}`],
    ];
    cards.forEach(([lbl, val], idx) => {
      const cx = 34 + idx * 242;
      ctx.fillStyle = '#111a28';
      ctx.fillRect(cx, 78, 224, 96);
      ctx.strokeStyle = '#293548';
      ctx.lineWidth = 2;
      ctx.strokeRect(cx, 78, 224, 96);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 16px Inter, sans-serif';
      ctx.fillText(lbl, cx + 16, 108);
      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 30px ui-monospace, monospace';
      ctx.fillText(val, cx + 16, 152);
    });

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 18px Inter, sans-serif';
    ctx.fillText('RECENT PERSISTED EVENTS:', 34, 212);

    if (!recentEvents.length) {
      ctx.fillStyle = '#64748b';
      ctx.font = '500 20px ui-monospace, monospace';
      ctx.fillText('No persisted events yet — standing by for worker telemetry.', 34, 256);
    } else {
      recentEvents.slice(0, 5).forEach((ev, i) => {
        const y = 248 + i * 34;
        ctx.fillStyle =
          ev.severity === 'ERROR' || ev.severity === 'FATAL'
            ? '#f87171'
            : ev.severity === 'WARN'
              ? '#fbbf24'
              : '#cbd5e1';
        ctx.font = '500 18px ui-monospace, monospace';
        const line = `[${ev.severity || 'INFO'}] ${ev.agentId || 'system'} · ${ev.eventType} · ${(ev.errorMessage || ev.outputSummary || '').slice(0, 52)}`;
        ctx.fillText(line, 34, y);
      });
    }
    tex.needsUpdate = true;
  };

  draw();
  return { texture: tex, update: draw };
}

/**
 * Builds the 3D Virtual AI Company HQ architecture using instancing for structural regularity,
 * translucent glass department walls, warm/cool balanced studio lighting, and a real-time wall screen.
 */
export function buildOfficeArchitecture(scene) {
  const root = new THREE.Group();
  root.name = 'OfficeArchitecture';

  // Floor base
  const floorGeo = new THREE.PlaneGeometry(42, 28);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x0f1622,
    roughness: 0.72,
    metalness: 0.14,
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  floor.name = 'OfficeFloor';
  root.add(floor);

  // Subtle instanced floor grid lines for architectural depth
  const gridTileGeo = new THREE.PlaneGeometry(3.85, 3.85);
  const gridTileMat = new THREE.MeshStandardMaterial({
    color: 0x131d2d,
    roughness: 0.8,
    metalness: 0.1,
  });
  const cols = 10;
  const rows = 7;
  const floorTiles = new THREE.InstancedMesh(gridTileGeo, gridTileMat, cols * rows);
  floorTiles.receiveShadow = true;
  floorTiles.name = 'OfficeFloor';
  const dummy = new THREE.Object3D();
  let tIdx = 0;
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      dummy.position.set((c - (cols - 1) / 2) * 4.0, 0.004, (r - (rows - 1) / 2) * 4.0);
      dummy.rotation.set(-Math.PI / 2, 0, 0);
      dummy.updateMatrix();
      floorTiles.setMatrixAt(tIdx++, dummy.matrix);
    }
  }
  floorTiles.instanceMatrix.needsUpdate = true;
  root.add(floorTiles);

  // Department subtle architectural rugs + glass partitions + signs
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x94a3b8,
    transparent: true,
    opacity: 0.14,
    roughness: 0.1,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const mullionMat = new THREE.MeshStandardMaterial({ color: 0x263244, metalness: 0.6, roughness: 0.35 });

  Object.values(DEPARTMENT_ZONES).forEach((zone) => {
    const rug = new THREE.Mesh(
      new THREE.BoxGeometry(zone.size.w - 0.6, 0.02, zone.size.d - 0.6),
      new THREE.MeshStandardMaterial({ color: 0x152031, roughness: 0.92, metalness: 0.04 })
    );
    rug.position.set(zone.center.x, 0.012, zone.center.z);
    rug.receiveShadow = true;
    rug.name = 'OfficeFloor';
    root.add(rug);

    // Subtle accent perimeter trim strip
    const trim = new THREE.Mesh(
      new THREE.BoxGeometry(zone.size.w - 0.55, 0.026, 0.06),
      new THREE.MeshStandardMaterial({
        color: zone.accent,
        emissive: zone.accent,
        emissiveIntensity: 0.28,
        roughness: 0.4,
      })
    );
    trim.position.set(zone.center.x, 0.016, zone.center.z + (zone.center.z < 0 ? zone.size.d / 2 - 0.3 : -zone.size.d / 2 + 0.3));
    root.add(trim);

    // Overhead department plaque
    const signTex = createSignTexture(zone.title, `${zone.id.toUpperCase()} ZONE`, zone.accent);
    const signMesh = new THREE.Mesh(
      new THREE.BoxGeometry(4.2, 0.9, 0.08),
      new THREE.MeshStandardMaterial({ map: signTex, roughness: 0.35, metalness: 0.2 })
    );
    signMesh.position.set(zone.center.x, 3.8, zone.center.z - zone.size.d / 2 + 0.4);
    root.add(signMesh);
  });

  // Translucent glass partitions separating north wings (Research / Creative / Ops)
  const dividerXs = [-5.0, 7.6];
  dividerXs.forEach((dx) => {
    const glass = new THREE.Mesh(new THREE.BoxGeometry(0.06, 2.8, 9.2), glassMat);
    glass.position.set(dx, 1.4, -7.5);
    root.add(glass);

    const topRail = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.08, 9.3), mullionMat);
    topRail.position.set(dx, 2.82, -7.5);
    root.add(topRail);
  });

  // Perimeter rear & side architectural walls with vertical warm light sconces
  const wallMat = new THREE.MeshStandardMaterial({ color: 0x0b1019, roughness: 0.85, metalness: 0.1 });
  const backWall = new THREE.Mesh(new THREE.BoxGeometry(42, 5.2, 0.35), wallMat);
  backWall.position.set(0, 2.6, -13.6);
  backWall.receiveShadow = true;
  root.add(backWall);

  const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.35, 5.2, 28), wallMat);
  leftWall.position.set(-20.8, 2.6, 0);
  leftWall.receiveShadow = true;
  root.add(leftWall);

  // Digital Display Wall in back center (real-time telemetry projection)
  const wallDisplay = createWallScreenTexture();
  const displayFrame = new THREE.Mesh(
    new THREE.BoxGeometry(8.6, 3.6, 0.18),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.5, roughness: 0.4 })
  );
  displayFrame.position.set(1.5, 2.6, -13.3);
  root.add(displayFrame);

  const displayPanel = new THREE.Mesh(
    new THREE.PlaneGeometry(8.2, 3.25),
    new THREE.MeshStandardMaterial({
      map: wallDisplay.texture,
      emissive: 0xffffff,
      emissiveMap: wallDisplay.texture,
      emissiveIntensity: 0.55,
      roughness: 0.25,
    })
  );
  displayPanel.position.set(1.5, 2.6, -13.19);
  root.add(displayPanel);

  // Server rack bank inside Operations zone (Instanced racks + status LEDs)
  const rackGeo = new THREE.BoxGeometry(0.95, 2.35, 0.95);
  const rackMat = new THREE.MeshStandardMaterial({ color: 0x111827, metalness: 0.55, roughness: 0.4 });
  const rackCount = 4;
  const racks = new THREE.InstancedMesh(rackGeo, rackMat, rackCount);
  racks.castShadow = true;
  racks.receiveShadow = true;
  for (let i = 0; i < rackCount; i++) {
    dummy.position.set(15.8 + i * 1.15, 1.18, -11.4);
    dummy.rotation.set(0, 0, 0);
    dummy.updateMatrix();
    racks.setMatrixAt(i, dummy.matrix);

    const ledBar = new THREE.Mesh(
      new THREE.BoxGeometry(0.7, 0.04, 0.03),
      new THREE.MeshBasicMaterial({ color: i % 2 === 0 ? 0x10b981 : 0x38bdf8 })
    );
    ledBar.position.set(15.8 + i * 1.15, 1.8, -10.9);
    root.add(ledBar);
  }
  racks.instanceMatrix.needsUpdate = true;
  root.add(racks);

  // Central Collaboration / Meeting Glass Table
  const meetingTable = new THREE.Group();
  meetingTable.position.set(1.5, 0, -0.8);
  const tableTop = new THREE.Mesh(new THREE.CylinderGeometry(2.1, 2.1, 0.06, 36), glassMat);
  tableTop.position.y = 0.78;
  tableTop.castShadow = true;
  meetingTable.add(tableTop);
  const tableBase = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.75, 0.76, 20), mullionMat);
  tableBase.position.y = 0.38;
  meetingTable.add(tableBase);
  const centerHoloRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.85, 0.025, 12, 48),
    new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
  );
  centerHoloRing.rotation.x = Math.PI / 2;
  centerHoloRing.position.y = 0.83;
  meetingTable.add(centerHoloRing);
  root.add(meetingTable);

  // Overhead ceiling lighting beams (instanced)
  const beamGeo = new THREE.BoxGeometry(36, 0.14, 0.28);
  const beamMat = new THREE.MeshStandardMaterial({
    color: 0x263244,
    emissive: 0xbae6fd,
    emissiveIntensity: 0.18,
  });
  const beams = new THREE.InstancedMesh(beamGeo, beamMat, 3);
  [-7.5, -0.8, 6.2].forEach((z, i) => {
    dummy.position.set(1.0, 5.2, z);
    dummy.rotation.set(0, 0, 0);
    dummy.updateMatrix();
    beams.setMatrixAt(i, dummy.matrix);
  });
  beams.instanceMatrix.needsUpdate = true;
  root.add(beams);

  // Balanced studio lighting rig
  const hemi = new THREE.HemisphereLight(0xdbeafe, 0x0f172a, 0.95);
  root.add(hemi);

  const keyLight = new THREE.DirectionalLight(0xfff7ed, 1.85);
  keyLight.position.set(16, 26, 18);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = 75;
  keyLight.shadow.camera.left = -24;
  keyLight.shadow.camera.right = 24;
  keyLight.shadow.camera.top = 20;
  keyLight.shadow.camera.bottom = -20;
  keyLight.shadow.bias = -0.0005;
  root.add(keyLight);

  const coolFill = new THREE.DirectionalLight(0x7dd3fc, 0.65);
  coolFill.position.set(-18, 12, -16);
  root.add(coolFill);

  scene.add(root);

  return {
    root,
    floorMesh: floor,
    wallDisplay,
  };
}
