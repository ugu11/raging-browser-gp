import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const VERT = 'varying vec2 p; void main() { p = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const pass = (fragmentShader: string, uniforms: Record<string, unknown>, extra: THREE.ShaderMaterialParameters = {}) => new FullScreenQuad(new THREE.ShaderMaterial({
  vertexShader: VERT, fragmentShader: `varying vec2 p;\n${fragmentShader}`, uniforms: Object.fromEntries(Object.entries(uniforms).map(([k, value]) => [k, { value }])),
  depthTest: false, depthWrite: false, ...extra,
}));
const LEVELS = 4;

/** Glow around bright things, a blur towards the edges at speed, and a light colour grade, in one final pass. */
export class PostChain {
  private scene = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  private glow = Array.from({ length: LEVELS }, () => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false }));
  private down = pass(`uniform sampler2D map; uniform vec2 texel; uniform float cut; void main() {
    vec3 c = vec3(0.0);
    for (int i = 0; i < 4; i++) {
      vec3 s = min(texture2D(map, p + texel * vec2(i % 2 == 0 ? -1.0 : 1.0, i < 2 ? -1.0 : 1.0)).rgb, vec3(12.0));
      // Dividing by brightness keeps one tiny highlight from flickering across the whole glow.
      float l = max(s.r, max(s.g, s.b));
      c += cut > 0.0 ? s * smoothstep(cut, cut + 1.2, l) / (1.0 + l * 0.25) : s;
    }
    gl_FragColor = vec4(c * 0.25, 1.0); }`, { map: null, texel: new THREE.Vector2(), cut: 0 });
  private up = pass(`uniform sampler2D map; uniform vec2 texel; void main() {
    vec3 c = texture2D(map, p).rgb * 4.0;
    for (int i = 0; i < 4; i++) c += texture2D(map, p + texel * vec2(i % 2 == 0 ? -1.0 : 1.0, i < 2 ? -1.0 : 1.0)).rgb * 2.0;
    gl_FragColor = vec4(c / 12.0, 1.0); }`, { map: null, texel: new THREE.Vector2() }, { blending: THREE.AdditiveBlending, transparent: true });
  private final = pass(`uniform sampler2D map, glow; uniform float rush, aspect; void main() {
    vec2 out2 = p - vec2(0.5, 0.52);
    float edge = smoothstep(0.22, 0.75, length(out2 * vec2(min(aspect, 1.8) * 0.62, 1.0)));
    vec3 c = texture2D(map, p).rgb;
    if (rush * edge > 0.02) {
      // The start of the samples is shuffled per pixel, which hides the steps between them.
      float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      for (int i = 0; i < 6; i++) c += texture2D(map, p - out2 * edge * rush * 0.075 * (float(i) + j) / 6.0).rgb;
      c /= 7.0;
    }
    c += texture2D(glow, p).rgb * 0.22;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = max(mix(vec3(l), c, 1.03), 0.0) * (1.0 - 0.2 * edge);
    gl_FragColor = vec4(c, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`, { map: this.scene.texture, glow: this.glow[0]!.texture, rush: 0, aspect: 1 });

  /** What the scene is drawn into, so shaders can be compiled for it ahead of time. */
  get target() { return this.scene; }
  setSize(w: number, h: number) {
    this.scene.setSize(w, h);
    this.glow.forEach((g, i) => g.setSize(Math.max(1, w >> (i + 1)), Math.max(1, h >> (i + 1))));
  }
  /** `rush` 0..1 is how strongly speed blurs the edges. */
  render(r: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, rush: number) {
    const u = (q: FullScreenQuad) => (q.material as THREE.ShaderMaterial).uniforms, auto = r.autoClear;
    r.setRenderTarget(this.scene);
    r.render(scene, camera);
    let from: THREE.WebGLRenderTarget = this.scene;
    this.glow.forEach((g, i) => {
      const d = u(this.down);
      d.map!.value = from.texture; d.texel!.value.set(0.5 / g.width, 0.5 / g.height); d.cut!.value = i ? 0 : 1.05;
      r.setRenderTarget(g);
      this.down.render(r);
      from = g;
    });
    r.autoClear = false;
    for (let i = LEVELS - 1; i > 0; i--) {
      const s = this.glow[i]!, d = u(this.up);
      d.map!.value = s.texture; d.texel!.value.set(1 / s.width, 1 / s.height);
      r.setRenderTarget(this.glow[i - 1]!);
      this.up.render(r);
    }
    r.autoClear = auto;
    r.setRenderTarget(null);
    u(this.final).rush!.value = rush; u(this.final).aspect!.value = this.scene.width / this.scene.height;
    this.final.render(r);
  }
  dispose() {
    for (const t of [this.scene, ...this.glow]) t.dispose();
    for (const q of [this.down, this.up, this.final]) { q.material.dispose(); q.dispose(); }
  }
}
