// 3D item viewer (three.js). Loads a glTF/GLB model when the item has one;
// otherwise shows the item's thumbnail as a layered, rotatable 3D card.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const proxy = u => '/api/img?u=' + encodeURIComponent(u);

export function mountViewer(el, { thumb, model, name }) {
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); }
  catch { el.innerHTML = '<p class="v3msg">3D preview needs WebGL, which this browser doesn’t have.</p>'; return () => {}; }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  el.replaceChildren(renderer.domElement);
  const note = document.createElement('span'); note.className = 'v3note'; el.append(note);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 50);
  camera.position.set(0, 0.25, 4.2);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3850, 1.6));
  const key = new THREE.DirectionalLight(0xffffff, 2.2); key.position.set(2, 3, 4); scene.add(key);
  const rim = new THREE.DirectionalLight(0xe5383b, 1.2); rim.position.set(-3, 1, -3); scene.add(rim);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.enablePan = false; controls.minDistance = 2; controls.maxDistance = 8;
  controls.autoRotate = !matchMedia('(prefers-reduced-motion: reduce)').matches; controls.autoRotateSpeed = 1.6;
  let resume;
  controls.addEventListener('start', () => { clearTimeout(resume); controls.autoRotate = false; });
  controls.addEventListener('end', () => { resume = setTimeout(() => { controls.autoRotate = !matchMedia('(prefers-reduced-motion: reduce)').matches; }, 2500); });

  const stage = new THREE.Group(); scene.add(stage);
  let dead = false, raf = 0;

  function fit(obj, size = 1.8) {
    const box = new THREE.Box3().setFromObject(obj), c = box.getCenter(new THREE.Vector3()), d = box.getSize(new THREE.Vector3());
    obj.position.sub(c); obj.scale.setScalar(size / (Math.max(d.x, d.y, d.z) || 1));
    obj.position.multiplyScalar(obj.scale.x);
  }

  function showThumb(why) {
    if (!thumb) { el.innerHTML = '<p class="v3msg">No 3D preview for this item yet.</p>'; return; }
    note.textContent = (why ? why + ' ' : '') + 'Drag to rotate';
    new THREE.TextureLoader().setCrossOrigin('anonymous').load(proxy(thumb), tex => {
      if (dead) return tex.dispose();
      tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
      const aspect = tex.image.width / tex.image.height, w = aspect >= 1 ? 1.8 : 1.8 * aspect, h = aspect >= 1 ? 1.8 / aspect : 1.8;
      const LAYERS = 22, DEPTH = 0.22, geo = new THREE.PlaneGeometry(w, h);
      const edge = new THREE.MeshStandardMaterial({ map: tex, color: 0x6d6a80, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.6 });
      const face = new THREE.MeshStandardMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.45 });
      for (let i = 0; i < LAYERS; i++) {
        const m = new THREE.Mesh(geo, i === 0 || i === LAYERS - 1 ? face : edge);
        m.position.z = (i / (LAYERS - 1) - 0.5) * DEPTH; stage.add(m);
      }
      stage.rotation.y = -0.5;
    }, undefined, () => { if (!dead) el.innerHTML = '<p class="v3msg">Couldn’t load the preview image.</p>'; });
  }

  if (model) {
    note.textContent = 'Loading model…';
    new GLTFLoader().load(proxy(model), g => {
      if (dead) return;
      fit(g.scene); stage.add(g.scene); note.textContent = 'Drag to rotate · scroll to zoom';
    }, undefined, () => { if (!dead) showThumb('Model unavailable, showing thumbnail.'); });
  } else showThumb('No model published for this item, showing thumbnail.');

  const resize = () => { const w = el.clientWidth || 300, h = el.clientHeight || 300; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); };
  const ro = new ResizeObserver(resize); ro.observe(el); resize();
  const loop = () => {
    if (dead) return;
    if (!el.isConnected) return dispose();
    controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop);
  };
  loop();

  function dispose() {
    if (dead) return; dead = true; cancelAnimationFrame(raf); clearTimeout(resume); ro.disconnect(); controls.dispose();
    scene.traverse(o => { o.geometry?.dispose(); [].concat(o.material || []).forEach(m => { m.map?.dispose(); m.dispose(); }); });
    renderer.dispose();
  }
  return dispose;
}
