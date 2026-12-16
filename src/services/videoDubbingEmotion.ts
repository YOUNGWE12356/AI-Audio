export const VIDEO_DUBBING_EMOTIONS = [
  { id: 'natural', label: '自然', tag: '' },
  { id: 'playful', label: '俏皮可爱', tag: 'playful' },
  { id: 'happy', label: '开心', tag: 'cheerful' },
  { id: 'gentle', label: '温柔', tag: 'gently' },
  { id: 'excited', label: '激动', tag: 'excited' },
  { id: 'worried', label: '紧张', tag: 'nervous' },
  { id: 'sad', label: '悲伤', tag: 'sad' },
  { id: 'serious', label: '严肃', tag: 'serious' },
] as const;

export type VideoDubbingEmotion = (typeof VIDEO_DUBBING_EMOTIONS)[number]['id'];

export function applyVideoDubbingEmotion(text: string, emotion: unknown) {
  const tag = VIDEO_DUBBING_EMOTIONS.find(item => item.id === emotion)?.tag;
  return tag && text ? `[${tag}] ${text}` : text;
}
