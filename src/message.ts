import type { Session, h } from '@luckylillia-dev/plugin-sdk'

export function messageInput(session: Pick<Session, 'elements'>): string {
  const parts: string[] = []
  const visit = (elements: h[]) => {
    for (const element of elements) {
      if (element.type === 'quote') continue
      if (element.type === 'text') parts.push(String(element.attrs.content ?? ''))
      else if (element.type === 'a') parts.push(String(element.attrs.href ?? ''))
      else if (['json', 'ntqq:ark', 'qq:ark', 'luckylillia:ark'].includes(element.type)) {
        const data = element.attrs.data ?? element.attrs.content ?? element.attrs
        parts.push(typeof data === 'string' ? data : JSON.stringify(data))
      } else if (!['img', 'image', 'video', 'audio', 'file'].includes(element.type)) visit(element.children)
    }
  }
  visit(session.elements)
  return parts.join('\n').slice(0, 131072)
}
