import * as THREE from 'three';

const SKIN_TONES = [0xf1c27d, 0xe0ac69, 0xc68642, 0x8d5524, 0xffdbac];
const HAIR_COLORS = [0x1c1917, 0x292524, 0x451a03, 0x78350f, 0x334155];
const OUTFIT_PALETTES = {
  research: [0x1e3a5f, 0x164e63, 0x334155],
  creative: [0x3b2868, 0x4c1d95, 0x312e81],
  production: [0x422006, 0x7c2d12, 0x1e293b],
  distribution: [0x064e3b, 0x14532d, 0x1f2937],
  operations: [0x134e4a, 0x0f172a, 0x334155],
};

function hashCode(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function drawRoleScreen(canvas, emp) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  const state = emp.officeState || 'IDLE';

  ctx.fillStyle = state === 'FAILED' ? '#240b10' : state === 'PAUSED' ? '#0b1018' : '#08121f';
  ctx.fillRect(0, 0, w, h);

  // Header status bar
  const barColor =
    state === 'RUNNING' || state === 'THINKING'
      ? '#0ea5e9'
      : state === 'WAITING_FOR_APPROVAL' || state === 'RETRYING'
        ? '#f59e0b'
        : state === 'FAILED'
          ? '#ef4444'
          : state === 'COMPLETED'
            ? '#10b981'
            : '#334155';

  ctx.fillStyle = barColor;
  ctx.fillRect(0, 0, w, 28);
  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 15px ui-monospace, monospace';
  ctx.fillText(`${emp.name.slice(0, 22)} · ${state}`, 10, 19);

  // Role-specific workstation UI mockup driven strictly by real state
  const id = emp.agentId;
  ctx.fillStyle = '#142236';
  ctx.fillRect(10, 38, w - 20, h - 50);

  if (state === 'PAUSED') {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 22px ui-monospace, monospace';
    ctx.fillText('WORKSTATION PAUSED', 42, 118);
  } else if (state === 'FAILED') {
    ctx.fillStyle = '#fca5a5';
    ctx.font = '700 18px ui-monospace, monospace';
    ctx.fillText('EXECUTION ERROR', 18, 66);
    ctx.font = '400 13px ui-monospace, monospace';
    const msg = emp.latestError?.errorMessage || 'Check error log in Inspector';
    ctx.fillText(msg.slice(0, 40), 18, 96);
    ctx.fillText(msg.slice(40, 80), 18, 116);
  } else if (id.includes('tts') || id.includes('voice')) {
    // Waveform display
    for (let i = 0; i < 24; i++) {
      const amp = state === 'RUNNING' ? 14 + ((i * 19) % 44) : 10;
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(18 + i * 11, 108 - amp / 2, 6, amp);
    }
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '500 13px ui-monospace, monospace';
    ctx.fillText(`Model: ${emp.modelName}`, 18, 162);
  } else if (id.includes('trend') || id.includes('qa')) {
    // Trend chart / QA bars
    [0.45, 0.72, 0.58, 0.9, 0.76].forEach((v, idx) => {
      ctx.fillStyle = idx === 3 ? '#10b981' : '#38bdf8';
      const bh = v * 75;
      ctx.fillRect(24 + idx * 52, 145 - bh, 30, bh);
    });
  } else if (id.includes('image') || id.includes('character')) {
    // Visual frames preview grid
    ['#1e3a5f', '#4c1d95', '#065f46', '#7c2d12'].forEach((c, idx) => {
      ctx.fillStyle = c;
      ctx.fillRect(20 + (idx % 2) * 135, 50 + Math.floor(idx / 2) * 56, 122, 46);
    });
  } else {
    // Research / Script / Editing / Upload console lines
    for (let l = 0; l < 5; l++) {
      ctx.fillStyle = l === 0 ? '#38bdf8' : '#334155';
      ctx.fillRect(20, 52 + l * 22, 95 + ((l * 57) % 160), 10);
    }
  }

  // Real current task action + progress footer
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '600 12px Inter, system-ui, sans-serif';
  if (emp.currentTask?.action) {
    const act = String(emp.currentTask.action);
    ctx.fillText(act.slice(0, 38), 16, h - 38);
  }
  ctx.fillStyle = '#94a3b8';
  ctx.font = '500 12px ui-monospace, monospace';
  const taskLine = emp.currentTask
    ? `RUN: ${emp.currentTask.runId} (${emp.currentTask.progressPct ?? 0}%)`
    : `RUNS: ${emp.performance?.totalJobs ?? 0} · IDLE`;
  ctx.fillText(taskLine.slice(0, 42), 16, h - 18);
}

function createNameplateTexture(emp) {
  const canvas = document.createElement('canvas');
  canvas.width = 420;
  canvas.height = 96;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'rgba(10, 16, 25, 0.92)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 3;
  ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 26px Inter, system-ui, sans-serif';
  ctx.fillText(emp.name.slice(0, 22), 16, 38);
  ctx.fillStyle = '#38bdf8';
  ctx.font = '600 18px ui-monospace, monospace';
  ctx.fillText(emp.role.slice(0, 28), 16, 72);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Builds one stylized-realistic articulated 3D human AI employee seated at a complete workstation.
 */
export function buildEmployeeWorkstation(emp, placement) {
  const h = hashCode(emp.agentId);
  const skinColor = SKIN_TONES[h % SKIN_TONES.length];
  const hairColor = HAIR_COLORS[(h >> 3) % HAIR_COLORS.length];
  const outfitList = OUTFIT_PALETTES[emp.department] || OUTFIT_PALETTES.operations;
  const jacketColor = outfitList[(h >> 5) % outfitList.length];

  const group = new THREE.Group();
  group.position.set(placement.x, placement.y, placement.z);
  group.rotation.y = placement.yaw;
  group.userData = { agentId: emp.agentId };

  // Tag all child meshes for instant raycaster click selection
  const tagPickable = (obj) => {
    obj.userData.agentId = emp.agentId;
  };

  // --- Desk ---
  const deskGroup = new THREE.Group();
  const deskTop = new THREE.Mesh(
    new THREE.BoxGeometry(2.15, 0.06, 0.96),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45, metalness: 0.15 })
  );
  deskTop.position.set(0, 0.74, -0.52);
  deskTop.castShadow = true;
  deskTop.receiveShadow = true;
  tagPickable(deskTop);
  deskGroup.add(deskTop);

  const legMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.6, roughness: 0.4 });
  [-0.95, 0.95].forEach((lx) => {
    [-0.92, -0.14].forEach((lz) => {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.72, 0.06), legMat);
      leg.position.set(lx, 0.36, lz);
      leg.castShadow = true;
      deskGroup.add(leg);
    });
  });

  // Keyboard & Mouse
  const keyboard = new THREE.Mesh(
    new THREE.BoxGeometry(0.48, 0.02, 0.16),
    new THREE.MeshStandardMaterial({ color: 0x090d14, roughness: 0.6 })
  );
  keyboard.position.set(0, 0.78, -0.25);
  deskGroup.add(keyboard);

  const mouse = new THREE.Mesh(
    new THREE.BoxGeometry(0.07, 0.02, 0.11),
    new THREE.MeshStandardMaterial({ color: 0x090d14, roughness: 0.5 })
  );
  mouse.position.set(0.36, 0.78, -0.25);
  deskGroup.add(mouse);

  // Monitors (primary curved/wide monitor + secondary monitor for research/video/QA)
  const screenCanvas = document.createElement('canvas');
  screenCanvas.width = 320;
  screenCanvas.height = 200;
  drawRoleScreen(screenCanvas, emp);
  const screenTexture = new THREE.CanvasTexture(screenCanvas);
  screenTexture.colorSpace = THREE.SRGBColorSpace;

  const monitorMat = new THREE.MeshStandardMaterial({ color: 0x0b1018, roughness: 0.35, metalness: 0.5 });
  const screenMat = new THREE.MeshStandardMaterial({
    map: screenTexture,
    emissive: 0xffffff,
    emissiveMap: screenTexture,
    emissiveIntensity: 0.65,
    roughness: 0.25,
  });

  const monitorBody = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.54, 0.04), monitorMat);
  monitorBody.position.set(-0.18, 1.15, -0.78);
  monitorBody.castShadow = true;
  tagPickable(monitorBody);
  deskGroup.add(monitorBody);

  const monitorScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.89, 0.48), screenMat);
  monitorScreen.position.set(-0.18, 1.15, -0.758);
  tagPickable(monitorScreen);
  deskGroup.add(monitorScreen);

  const standNeck = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.24, 0.06), legMat);
  standNeck.position.set(-0.18, 0.88, -0.80);
  deskGroup.add(standNeck);

  // Secondary vertical/angled monitor
  const sideMon = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.42, 0.035), monitorMat);
  sideMon.position.set(0.62, 1.1, -0.68);
  sideMon.rotation.y = -0.35;
  sideMon.castShadow = true;
  tagPickable(sideMon);
  deskGroup.add(sideMon);

  const sideScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.37), screenMat);
  sideScreen.position.set(0.62, 1.1, -0.66);
  sideScreen.rotation.y = -0.35;
  tagPickable(sideScreen);
  deskGroup.add(sideScreen);

  // Warm Desk Lamp
  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.08, 0.03, 12), legMat);
  lampBase.position.set(-0.88, 0.785, -0.75);
  deskGroup.add(lampBase);
  const lampArm = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.38, 0.03), legMat);
  lampArm.position.set(-0.88, 0.96, -0.75);
  deskGroup.add(lampArm);
  const lampBulb = new THREE.Mesh(
    new THREE.BoxGeometry(0.14, 0.04, 0.08),
    new THREE.MeshBasicMaterial({ color: 0xfde68a })
  );
  lampBulb.position.set(-0.82, 1.14, -0.7);
  deskGroup.add(lampBulb);

  // Desk LED status strip
  const statusMat = new THREE.MeshBasicMaterial({ color: 0x10b981 });
  const statusStrip = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.03, 0.025), statusMat);
  statusStrip.position.set(0, 0.74, -0.04);
  deskGroup.add(statusStrip);

  // Role Nameplate
  const nameTex = createNameplateTexture(emp);
  const nameplate = new THREE.Mesh(
    new THREE.PlaneGeometry(1.35, 0.31),
    new THREE.MeshBasicMaterial({ map: nameTex, transparent: true })
  );
  nameplate.position.set(0, 0.32, -0.02);
  deskGroup.add(nameplate);

  group.add(deskGroup);

  // --- Ergonomic Office Chair ---
  const chairGroup = new THREE.Group();
  chairGroup.position.set(0, 0, 0.38);
  const chairMat = new THREE.MeshStandardMaterial({ color: 0x18212f, roughness: 0.7 });
  const seat = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.08, 0.48), chairMat);
  seat.position.y = 0.46;
  seat.castShadow = true;
  chairGroup.add(seat);
  const backrest = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.56, 0.07), chairMat);
  backrest.position.set(0, 0.78, 0.22);
  backrest.castShadow = true;
  chairGroup.add(backrest);
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.38, 10), legMat);
  stem.position.y = 0.25;
  chairGroup.add(stem);
  const starBase = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.3, 0.05, 5), legMat);
  starBase.position.y = 0.05;
  chairGroup.add(starBase);
  group.add(chairGroup);

  // --- Articulated Human AI Employee Avatar (Rigged Pivot Hierarchy for AnimationMixer) ---
  const rigRoot = new THREE.Group();
  rigRoot.position.set(0, 0.50, 0.36);

  const skinMat = new THREE.MeshStandardMaterial({ color: skinColor, roughness: 0.62, metalness: 0.02 });
  const jacketMat = new THREE.MeshStandardMaterial({ color: jacketColor, roughness: 0.72, metalness: 0.05 });
  const shirtMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.8 });
  const pantsMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.85 });
  const hairMat = new THREE.MeshStandardMaterial({ color: hairColor, roughness: 0.78 });

  const hips = new THREE.Group();
  hips.name = 'hips';
  rigRoot.add(hips);

  const pelvisMesh = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.14, 0.24), pantsMat);
  pelvisMesh.castShadow = true;
  tagPickable(pelvisMesh);
  hips.add(pelvisMesh);

  // Seated Legs (thighs forward toward desk + shins down)
  [-0.1, 0.1].forEach((lx) => {
    const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.072, 0.28, 4, 10), pantsMat);
    thigh.rotation.x = Math.PI / 2;
    thigh.position.set(lx, 0.02, -0.18);
    thigh.castShadow = true;
    tagPickable(thigh);
    hips.add(thigh);

    const shin = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.32, 4, 10), pantsMat);
    shin.position.set(lx, -0.22, -0.34);
    shin.castShadow = true;
    tagPickable(shin);
    hips.add(shin);

    const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.06, 0.2), legMat);
    shoe.position.set(lx, -0.44, -0.39);
    hips.add(shoe);
  });

  // Spine + Chest
  const spine = new THREE.Group();
  spine.name = 'spine';
  spine.position.set(0, 0.08, 0);
  hips.add(spine);

  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.44, 0.22), jacketMat);
  torso.position.y = 0.22;
  torso.castShadow = true;
  tagPickable(torso);
  spine.add(torso);

  const shirtCollar = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.18, 0.23), shirtMat);
  shirtCollar.position.set(0, 0.33, -0.005);
  spine.add(shirtCollar);

  // Neck + Head
  const headGroup = new THREE.Group();
  headGroup.name = 'head';
  headGroup.position.set(0, 0.48, 0);
  spine.add(headGroup);

  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.06, 0.09, 10), skinMat);
  neck.position.y = 0.04;
  headGroup.add(neck);

  const headMesh = new THREE.Mesh(new THREE.SphereGeometry(0.145, 18, 16), skinMat);
  headMesh.position.y = 0.18;
  headMesh.scale.set(0.95, 1.08, 0.98);
  headMesh.castShadow = true;
  tagPickable(headMesh);
  headGroup.add(headMesh);

  // Hair variations
  const hairStyle = h % 3;
  const hairCap = new THREE.Mesh(new THREE.SphereGeometry(0.152, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.56), hairMat);
  hairCap.position.set(0, 0.20, 0.01);
  hairCap.rotation.x = -0.18;
  tagPickable(hairCap);
  headGroup.add(hairCap);
  if (hairStyle === 1) {
    const bun = new THREE.Mesh(new THREE.SphereGeometry(0.075, 12, 10), hairMat);
    bun.position.set(0, 0.26, 0.14);
    headGroup.add(bun);
  } else if (hairStyle === 2) {
    const sideHair = new THREE.Mesh(new THREE.BoxGeometry(0.29, 0.16, 0.16), hairMat);
    sideHair.position.set(0, 0.15, 0.05);
    headGroup.add(sideHair);
  }

  // Eyes (subtle facing monitor -Z)
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0x0f172a });
  [-0.048, 0.048].forEach((ex) => {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.016, 8, 8), eyeMat);
    eye.position.set(ex, 0.19, -0.132);
    headGroup.add(eye);
  });

  // Glasses accessory on analytical roles
  if (['trend_analysis_agent', 'fact_checking_agent', 'qa_agent'].includes(emp.agentId)) {
    const glassFrameMat = new THREE.MeshStandardMaterial({ color: 0xd97706, metalness: 0.7, roughness: 0.3 });
    [-0.048, 0.048].forEach((ex) => {
      const lensRim = new THREE.Mesh(new THREE.TorusGeometry(0.032, 0.006, 8, 16), glassFrameMat);
      lensRim.position.set(ex, 0.19, -0.145);
      headGroup.add(lensRim);
    });
  }

  // Studio Headphones on Hindi TTS Agent
  if (emp.agentId.includes('tts')) {
    const bandMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.3 });
    const band = new THREE.Mesh(new THREE.TorusGeometry(0.165, 0.015, 8, 24, Math.PI), bandMat);
    band.position.set(0, 0.21, 0);
    headGroup.add(band);
    [-0.16, 0.16].forEach((hx) => {
      const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.035, 12), bandMat);
      cup.rotation.z = Math.PI / 2;
      cup.position.set(hx, 0.17, 0);
      headGroup.add(cup);
    });
  }

  // Articulated Left & Right Arms (Shoulders + Forearms + Hands)
  const buildArm = (sideName, xSign) => {
    const shoulder = new THREE.Group();
    shoulder.name = `${sideName}Shoulder`;
    shoulder.position.set(xSign * 0.23, 0.40, 0);
    spine.add(shoulder);

    const upperArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.22, 4, 8), jacketMat);
    upperArm.position.set(0, -0.12, 0);
    upperArm.castShadow = true;
    tagPickable(upperArm);
    shoulder.add(upperArm);

    const forearm = new THREE.Group();
    forearm.name = `${sideName}Forearm`;
    forearm.position.set(0, -0.24, 0);
    shoulder.add(forearm);

    const forearmMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.042, 0.2, 4, 8), jacketMat);
    forearmMesh.rotation.x = Math.PI / 2;
    forearmMesh.position.set(0, 0, -0.12);
    forearmMesh.castShadow = true;
    tagPickable(forearmMesh);
    forearm.add(forearmMesh);

    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), skinMat);
    hand.position.set(0, 0, -0.24);
    tagPickable(hand);
    forearm.add(hand);
  };
  buildArm('left', -1);
  buildArm('right', 1);

  group.add(rigRoot);

  // Selection highlight floor ring + hovering status beacon (hidden when IDLE)
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.0,
    side: THREE.DoubleSide,
  });
  const selectRing = new THREE.Mesh(new THREE.RingGeometry(1.15, 1.32, 36), ringMat);
  selectRing.rotation.x = -Math.PI / 2;
  selectRing.position.set(0, 0.03, -0.05);
  group.add(selectRing);

  const beaconMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
  const beaconOrb = new THREE.Mesh(new THREE.OctahedronGeometry(0.14, 0), beaconMat);
  beaconOrb.position.set(0, 2.05, 0.1);
  beaconOrb.visible = false;
  group.add(beaconOrb);

  return {
    agentId: emp.agentId,
    group,
    rigRoot,
    selectRing,
    ringMat,
    beaconOrb,
    beaconMat,
    statusMat,
    screenCanvas,
    screenTexture,
    deskWorldAnchor: new THREE.Vector3(placement.x, 1.05, placement.z - 0.1),
    focusCameraPos: new THREE.Vector3(placement.x + 2.4, 2.75, placement.z + (placement.yaw === 0 ? 3.2 : -3.2)),
    focusTarget: new THREE.Vector3(placement.x, 1.05, placement.z - 0.2),
    updateScreen(updatedEmp) {
      drawRoleScreen(screenCanvas, updatedEmp);
      screenTexture.needsUpdate = true;
    },
  };
}
