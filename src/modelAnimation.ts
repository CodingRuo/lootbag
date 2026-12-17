import { tr } from "./i18n.ts";
import { AnimationMixer, Bone, Box3, LoopOnce, LoopRepeat, PropertyBinding, Vector3, type AnimationAction, type AnimationClip, type Object3D } from "three";

export function modelPreviewBounds(model: Object3D) {
  const box = new Box3().setFromObject(model);
  if (box.isEmpty()) {
    const position = new Vector3();
    model.updateWorldMatrix(true, true);
    model.traverse((child) => { if (child instanceof Bone) box.expandByPoint(child.getWorldPosition(position)); });
  }
  return box;
}

// A clip needs a duration, only parsable track names (three.js throws mid-binding otherwise) and one track that targets this model.
function playable(root: Object3D, clip: AnimationClip) {
  if (!Number.isFinite(clip.duration) || clip.duration <= 0 || !clip.tracks.length) return false;
  try {
    const nodes = clip.tracks.map((track) => PropertyBinding.parseTrackName(track.name).nodeName);
    return nodes.some((node) => PropertyBinding.findNode(root, node));
  } catch {
    return false;
  }
}

export class ModelAnimation {
  private mixer: AnimationMixer;
  private root: Object3D;
  private action: AnimationAction;
  private clip: AnimationClip;
  readonly clips: AnimationClip[];
  readonly skipped: number;
  private selected = 0;
  private loop = true;
  private speed = 1;

  constructor(root: Object3D, clips: AnimationClip[]) {
    const valid = clips.filter((clip) => playable(root, clip));
    if (!valid.length) throw new Error(tr("Die Animation hat keine gültigen Tracks oder keine gültige Dauer."));
    this.root = root;
    this.mixer = new AnimationMixer(root);
    this.clips = valid;
    this.skipped = clips.length - valid.length;
    this.clip = valid[0];
    this.action = this.mixer.clipAction(this.clip).setLoop(LoopRepeat, Infinity).play();
    this.action.clampWhenFinished = true;
    this.action.paused = true;
    this.mixer.update(0);
  }

  get state() {
    return {
      selected: this.selected, time: this.action.time, duration: this.clip.duration,
      playing: this.action.isRunning(), loop: this.loop, speed: this.speed,
    };
  }

  select(index: number) {
    if (!Number.isInteger(index) || !this.clips[index]) throw new Error(tr("Der Animations-Clip ist nicht verfügbar."));
    const playing = this.state.playing;
    // Bind the new clip first: if that throws, the current clip keeps playing.
    const action = this.mixer.clipAction(this.clips[index]).reset().play();
    if (action !== this.action) this.action.stop();
    this.selected = index;
    this.clip = this.clips[index];
    this.action = action;
    this.action.clampWhenFinished = true;
    this.setLoop(this.loop);
    this.setSpeed(this.speed);
    this.action.paused = !playing;
    this.mixer.update(0);
  }

  seek(time: number) {
    if (!Number.isFinite(time)) throw new Error(tr("Die Animations-Zeit ist ungültig."));
    this.action.time = Math.max(0, Math.min(time, this.clip.duration));
    this.mixer.update(0);
  }

  play() {
    if (this.action.time >= this.clip.duration) this.seek(0);
    this.action.paused = false;
  }

  pause() {
    this.action.paused = true;
  }

  setSpeed(speed: number) {
    if (!Number.isFinite(speed) || speed <= 0 || speed > 4) throw new Error(tr("Die Animations-Geschwindigkeit ist ungültig."));
    this.speed = speed;
    this.action.setEffectiveTimeScale(speed);
  }

  setLoop(loop: boolean) {
    this.loop = loop;
    this.action.setLoop(loop ? LoopRepeat : LoopOnce, loop ? Infinity : 1);
  }

  update(seconds: number) {
    this.mixer.update(seconds);
  }

  dispose() {
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.root);
  }
}
