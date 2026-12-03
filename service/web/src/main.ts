import { bootstrapBrowser, createBoardClient } from './api.ts'
import { renderBoard } from './views.ts'

const root = document.getElementById('app')!
try {
  await bootstrapBrowser()
  const board = renderBoard(root, createBoardClient())
  window.addEventListener('pagehide', () => board.dispose(), { once: true })
} catch (error) {
  root.replaceChildren()
  const message = document.createElement('p')
  message.setAttribute('role', 'alert')
  message.textContent = error instanceof Error ? error.message : '无法连接服务'
  root.append(message)
}
