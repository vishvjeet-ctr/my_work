import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildEmployeeWorkstation } from './employeeBuilder.js';
import { createEmployeeAnimator } from './employeeAnimations.js';
import { buildOfficeArchitecture } from './officeArchitecture.js';
import { computeWorkstationPlacements, DEPARTMENT_ZONES, OVERVIEW_CAMERA } from './officeLayout.js';
import { createWorkflowTrailsManager } from './workflowTrails.js';

/**
 * Full-screen WebGL 3D Virtual AI Company HQ powered by Three.js.
 * Renders real registered AI agents as animated human employees at dedicated desks,
 * real-time workflow light trails, smooth camera focus, and raycast selection.
 */
export class VirtualOffice3DEngine {
  constructor(container, { onSelectAgent, onDeselect, onWebglUnavailable }) {
    this.container = container;
    this.onSelectAgent = onSelectAgent;
    this.onDeselect = onDeselect;
    this.onWebglUnavailable = onWebglUnavailable;

    this.quality = 'high'; // 'high' | 'balanced' | 'low'
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.stationMap = new Map();
    this.animatorMap = new Map();
    this.selectedAgentId = null;
    this.filterMode = 'all'; // 'all' | 'active' | 'failed'
    this.lastEmployeesSignature = '';
    this.lastEmployees = [];
    this.lastConnections = [];

    this.tween = null; // { targetPos, targetLook }
    this.rafId = null;
    this.clock = new THREE.Clock();
    this.disposed = false;

    this._initRenderer();
  }

  _initRenderer() {
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch {
      this.onWebglUnavailable?.('WebGL initialization failed on this browser/device.');
      return;
    }

    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.domElement.className = 'office-webgl-canvas';
    this.renderer.domElement.setAttribute(
      'aria-label',
      'Interactive 3D Virtual AI Company Office. Drag to orbit, scroll to zoom, click any AI employee to inspect.'
    );

    this.container.innerHTML = '';
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x070b12);
    this.scene.fog = new THREE.FogExp2(0x070b12, 0.011);

    const rect = this.container.getBoundingClientRect();
    const w = Math.max(320, rect.width);
    const h = Math.max(320, rect.height);
    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.2, 160);
    this.camera.position.set(...OVERVIEW_CAMERA.pos);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.minDistance = 3.2;
    this.controls.maxDistance = 54;
    this.controls.target.set(...OVERVIEW_CAMERA.target);
    this.controls.update();

    this.renderer.setSize(w, h);

    this.arch = buildOfficeArchitecture(this.scene);
    this.trails = createWorkflowTrailsManager(this.scene);
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();

    this._bindEvents();
    this._animate();
  }

  _bindEvents() {
    this._onResize = () => {
      if (!this.renderer || this.disposed) return;
      const rect = this.container.getBoundingClientRect();
      const w = Math.max(320, rect.width);
      const h = Math.max(320, rect.height);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    };
    window.addEventListener('resize', this._onResize);

    const dom = this.renderer.domElement;
    let downX = 0;
    let downY = 0;

    dom.addEventListener('pointerdown', (e) => {
      downX = e.clientX;
      downY = e.clientY;
      // Stop automatic camera tween immediately when operator grabs controls
      if (e.button === 0 || e.button === 2) {
        this.tween = null;
      }
    });

    dom.addEventListener('pointerup', (e) => {
      if (e.button !== 0) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
      this._pickAtPointer(e, false);
    });

    dom.addEventListener('dblclick', (e) => {
      this._pickAtPointer(e, true);
    });
  }

  _pickAtPointer(e, tightZoom) {
    if (!this.scene) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const roots = Array.from(this.stationMap.values()).map((s) => s.group);
    const hits = this.raycaster.intersectObjects(roots, true);

    for (const hit of hits) {
      let obj = hit.object;
      while (obj && !obj.userData?.agentId) {
        obj = obj.parent;
      }
      if (obj?.userData?.agentId) {
        this.focusAgent(obj.userData.agentId, tightZoom);
        this.onSelectAgent?.(obj.userData.agentId);
        return;
      }
    }

    // Clicked office background / floor -> reset selection & return to overview
    this.selectAgentHighlight(null);
    this.resetCamera();
    this.onDeselect?.();
  }

  selectAgentHighlight(agentId) {
    this.selectedAgentId = agentId;
    this.stationMap.forEach((rig, id) => {
      rig.ringMat.opacity = id === agentId ? 0.92 : 0.0;
    });
  }

  focusAgent(agentId, tightZoom = false) {
    const rig = this.stationMap.get(agentId);
    if (!rig) return;
    this.selectAgentHighlight(agentId);
    const camPos = rig.focusCameraPos.clone();
    if (tightZoom) {
      camPos.lerp(rig.focusTarget, 0.35);
    }
    this.tween = {
      targetPos: camPos,
      targetLook: rig.focusTarget.clone(),
    };
  }

  focusDepartment(deptId) {
    const zone = DEPARTMENT_ZONES[deptId];
    if (!zone) {
      this.resetCamera();
      return;
    }
    this.selectAgentHighlight(null);
    this.tween = {
      targetPos: new THREE.Vector3(...zone.cameraPreset.pos),
      targetLook: new THREE.Vector3(...zone.cameraPreset.target),
    };
  }

  resetCamera() {
    this.tween = {
      targetPos: new THREE.Vector3(...OVERVIEW_CAMERA.pos),
      targetLook: new THREE.Vector3(...OVERVIEW_CAMERA.target),
    };
  }

  fitOffice() {
    this.selectAgentHighlight(null);
    this.tween = {
      targetPos: new THREE.Vector3(27.5, 24.0, 27.5),
      targetLook: new THREE.Vector3(0.5, 0.8, -0.5),
    };
  }

  setFilterMode(mode) {
    this.filterMode = mode;
    this._applyFilterVisibility();
  }

  setQuality(quality) {
    this.quality = quality;
    if (!this.renderer) return;
    if (quality === 'low') {
      this.renderer.shadowMap.enabled = false;
      this.renderer.setPixelRatio(1);
    } else if (quality === 'balanced') {
      this.renderer.shadowMap.enabled = true;
      this.renderer.setPixelRatio(Math.min(1.25, window.devicePixelRatio || 1));
    } else {
      this.renderer.shadowMap.enabled = true;
      this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    }
  }

  _applyFilterVisibility() {
    const empById = new Map(this.lastEmployees.map((e) => [e.agentId, e]));
    this.stationMap.forEach((rig, id) => {
      const emp = empById.get(id);
      if (!emp || this.filterMode === 'all') {
        rig.group.visible = true;
      } else if (this.filterMode === 'active') {
        rig.group.visible = ['RUNNING', 'THINKING', 'RETRYING', 'WAITING_FOR_APPROVAL'].includes(emp.officeState);
      } else if (this.filterMode === 'failed') {
        rig.group.visible = emp.officeState === 'FAILED';
      }
    });
  }

  /**
   * Synchronizes real MongoDB agents, states, wall metrics, and workflow connections cleanly.
   */
  syncOfficeState(state) {
    if (!this.scene || !state) return;
    const employees = state.employees || [];
    this.lastEmployees = employees;
    this.lastConnections = state.workflowConnections || [];

    const sig = employees.map((e) => `${e.agentId}:${e.department}`).join('|');
    if (sig !== this.lastEmployeesSignature) {
      this.lastEmployeesSignature = sig;
      // Rebuild workstation layout automatically when new agents or departments appear
      this.stationMap.forEach((rig) => {
        this.scene.remove(rig.group);
      });
      this.animatorMap.forEach((anim) => anim.dispose());
      this.stationMap.clear();
      this.animatorMap.clear();

      const placements = computeWorkstationPlacements(employees);
      for (const emp of employees) {
        const placement = placements.get(emp.agentId);
        if (!placement) continue;
        const rig = buildEmployeeWorkstation(emp, placement);
        const anim = createEmployeeAnimator(rig);
        this.scene.add(rig.group);
        this.stationMap.set(emp.agentId, rig);
        this.animatorMap.set(emp.agentId, anim);
      }
    }

    for (const emp of employees) {
      const anim = this.animatorMap.get(emp.agentId);
      if (anim) anim.setOfficeState(emp);
    }

    this.selectAgentHighlight(this.selectedAgentId);
    this._applyFilterVisibility();
    this.arch.wallDisplay.update(state.topMetrics, state.recentEvents);
    this.trails.updateConnections(this.lastConnections, this.stationMap);
  }

  _animate() {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(() => this._animate());

    const delta = Math.min(0.05, this.clock.getDelta());

    if (this.tween) {
      const lerpAlpha = Math.min(1, delta * 5.2);
      this.camera.position.lerp(this.tween.targetPos, lerpAlpha);
      this.controls.target.lerp(this.tween.targetLook, lerpAlpha);
      if (
        this.camera.position.distanceTo(this.tween.targetPos) < 0.08 &&
        this.controls.target.distanceTo(this.tween.targetLook) < 0.08
      ) {
        this.tween = null;
      }
    }

    this.controls.update();

    if (!this.reducedMotion) {
      this.animatorMap.forEach((anim) => anim.tick(delta));
      this.trails.tick(delta, true);
    } else {
      this.animatorMap.forEach((anim) => anim.tick(0));
    }

    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.disposed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this._onResize);
    this.animatorMap.forEach((anim) => anim.dispose());
    this.trails?.dispose();
    this.controls?.dispose();
    this.renderer?.dispose();
  }
}
