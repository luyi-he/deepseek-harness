import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the ShanghaiTech AI sidebar brand as a styled text label.
 * Replaces the DeepSeek wordmark SVG for the school distribution.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return (
    <span style={{ fontSize: Math.max(12, size * 0.6), fontWeight: 700, letterSpacing: '0.02em', whiteSpace: 'nowrap' }}>
      ShanghaiTech AI
    </span>
  )
}

export function OfficialBrandName() {
  return <span style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>ShanghaiTech AI</span>
}
