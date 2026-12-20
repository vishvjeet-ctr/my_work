import * as THREE from 'three';

const STATE_COLOR = {
  RUNNING: 0x38bdf8,
  THINKING: 0xa78bfa,
  WAITING: 0x64748b,
  WAITING_FOR_APPROVAL: 0xf59e0b,
  FAILED: 0xef4444,
  RETRYING: 0xf97316,
  PAUSED: 0x475569,
  COMPLETED: 0x10b981,
  IDLE: 0x1e293b,
};

function makeStateClip(state) {
  const tracks = [];
  const t3 = [0, 0.45, 0.9];

  if (state === 'RUNNING') {
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', t3, [-0.14, -0.17, -0.14]),
      new THREE.NumberKeyframeTrack('head.rotation[y]', [0, 0.9, 1.8], [-0.08, 0.10, -0.08]),
      new THREE.NumberKeyframeTrack('leftShoulder.rotation[x]', t3, [0.32, 0.36, 0.32]),
      new THREE.NumberKeyframeTrack('rightShoulder.rotation[x]', t3, [0.35, 0.31, 0.35]),
      new THREE.NumberKeyframeTrack('leftForearm.rotation[x]', [0, 0.18, 0.36], [0.05, -0.14, 0.05]),
      new THREE.NumberKeyframeTrack('rightForearm.rotation[x]', [0, 0.18, 0.36], [-0.12, 0.06, -0.12])
    );
  } else if (state === 'THINKING') {
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', [0, 1.2, 2.4], [-0.18, -0.22, -0.18]),
      new THREE.NumberKeyframeTrack('head.rotation[x]', [0, 1.2, 2.4], [-0.06, -0.14, -0.06]),
      new THREE.NumberKeyframeTrack('head.rotation[z]', [0, 1.2, 2.4], [0.04, -0.05, 0.04]),
      new THREE.NumberKeyframeTrack('rightShoulder.rotation[x]', [0, 1.2, 2.4], [0.55, 0.62, 0.55]),
      new THREE.NumberKeyframeTrack('rightForearm.rotation[x]', [0, 1.2, 2.4], [0.85, 0.95, 0.85]),
      new THREE.NumberKeyframeTrack('leftShoulder.rotation[x]', [0, 1.2, 2.4], [0.15, 0.15, 0.15])
    );
  } else if (state === 'WAITING_FOR_APPROVAL') {
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', [0, 1.0, 2.0], [0.02, 0.05, 0.02]),
      new THREE.NumberKeyframeTrack('head.rotation[x]', [0, 1.0, 2.0], [0.08, 0.14, 0.08]),
      new THREE.NumberKeyframeTrack('rightShoulder.rotation[x]', [0, 1.0, 2.0], [0.75, 0.88, 0.75]),
      new THREE.NumberKeyframeTrack('rightForearm.rotation[x]', [0, 1.0, 2.0], [0.45, 0.55, 0.45]),
      new THREE.NumberKeyframeTrack('leftShoulder.rotation[x]', [0, 1.0, 2.0], [0.05, 0.05, 0.05])
    );
  } else if (state === 'FAILED') {
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', [0, 1.0, 2.0], [-0.24, -0.26, -0.24]),
      new THREE.NumberKeyframeTrack('head.rotation[x]', [0, 1.0, 2.0], [-0.22, -0.28, -0.22]),
      new THREE.NumberKeyframeTrack('leftShoulder.rotation[x]', [0, 1.0, 2.0], [-0.08, -0.08, -0.08]),
      new THREE.NumberKeyframeTrack('rightShoulder.rotation[x]', [0, 1.0, 2.0], [-0.08, -0.08, -0.08])
    );
  } else if (state === 'RETRYING') {
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', [0, 0.35, 0.7], [-0.12, -0.20, -0.12]),
      new THREE.NumberKeyframeTrack('leftForearm.rotation[x]', [0, 0.25, 0.5], [0.1, -0.15, 0.1]),
      new THREE.NumberKeyframeTrack('rightForearm.rotation[x]', [0, 0.25, 0.5], [-0.15, 0.1, -0.15])
    );
  } else if (state === 'PAUSED') {
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', [0, 2.0], [0.18, 0.18]),
      new THREE.NumberKeyframeTrack('head.rotation[x]', [0, 2.0], [0.06, 0.06]),
      new THREE.NumberKeyframeTrack('leftShoulder.rotation[x]', [0, 2.0], [0.0, 0.0]),
      new THREE.NumberKeyframeTrack('rightShoulder.rotation[x]', [0, 2.0], [0.0, 0.0])
    );
  } else if (state === 'COMPLETED') {
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', [0, 1.2, 2.4], [0.04, 0.02, 0.04]),
      new THREE.NumberKeyframeTrack('head.rotation[x]', [0, 0.5, 1.0, 2.4], [0.05, -0.08, 0.05, 0.02]),
      new THREE.NumberKeyframeTrack('leftShoulder.rotation[x]', [0, 2.4], [0.06, 0.06]),
      new THREE.NumberKeyframeTrack('rightShoulder.rotation[x]', [0, 2.4], [0.06, 0.06])
    );
  } else {
    // WAITING & IDLE natural seated breathing
    tracks.push(
      new THREE.NumberKeyframeTrack('spine.rotation[x]', [0, 1.6, 3.2], [-0.02, -0.05, -0.02]),
      new THREE.NumberKeyframeTrack('head.rotation[y]', [0, 1.6, 3.2], [-0.04, 0.05, -0.04]),
      new THREE.NumberKeyframeTrack('leftShoulder.rotation[x]', [0, 3.2], [0.12, 0.12]),
      new THREE.NumberKeyframeTrack('rightShoulder.rotation[x]', [0, 3.2], [0.12, 0.12])
    );
  }

  return new THREE.AnimationClip(`pose_${state}`, -1, tracks);
}

const CLIP_CACHE = {};
function getClipForState(state) {
  const key = STATE_COLOR[state] ? state : 'IDLE';
  if (!CLIP_CACHE[key]) {
    CLIP_CACHE[key] = makeStateClip(key);
  }
  return CLIP_CACHE[key];
}

/**
 * Manages AnimationMixer state transitions & workstation indicators driven strictly by backend state.
 */
export function createEmployeeAnimator(stationRig) {
  const mixer = new THREE.AnimationMixer(stationRig.rigRoot);
  let currentState = null;
  let currentAction = null;

  const setOfficeState = (emp) => {
    const nextState = emp.officeState || 'IDLE';
    const colorHex = STATE_COLOR[nextState] ?? STATE_COLOR.IDLE;
    stationRig.statusMat.color.setHex(colorHex);

    const showBeacon = ['FAILED', 'WAITING_FOR_APPROVAL', 'RETRYING', 'PAUSED'].includes(nextState);
    stationRig.beaconOrb.visible = showBeacon;
    if (showBeacon) {
      stationRig.beaconMat.color.setHex(colorHex);
    }

    stationRig.updateScreen(emp);

    if (nextState !== currentState) {
      const nextClip = getClipForState(nextState);
      const nextAction = mixer.clipAction(nextClip);
      nextAction.reset();
      nextAction.play();
      if (currentAction && currentAction !== nextAction) {
        currentAction.crossFadeTo(nextAction, 0.28, false);
      }
      currentAction = nextAction;
      currentState = nextState;
    }
  };

  return {
    mixer,
    setOfficeState,
    tick(deltaSec) {
      mixer.update(deltaSec);
      if (stationRig.beaconOrb.visible) {
        stationRig.beaconOrb.rotation.y += deltaSec * 2.1;
      }
    },
    dispose() {
      mixer.stopAllAction();
    },
  };
}
