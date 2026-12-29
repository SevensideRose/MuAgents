import { useEffect, useRef, type ReactNode } from 'react'

const paths = {
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M6 18 18 6',
  search: 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-2.5 5.5 6 6',
  folder: 'M3 18V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v1M3 18l2-7h17l-2 7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  project: 'M3 5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM8 11l-2 2 2 2M15 11l2 2-2 2M13 10l-2 6',
  model: 'm12 2 9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
  bot: 'M12 3v3M3 13H1M23 13h-2M4 17V9a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3ZM9 12v2m6-2v2',
  team: 'M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2M16 4a4 4 0 0 1 0 8m2 3a4 4 0 0 1 4 4v2',
  shield: 'M12 2 4 5v6c0 6 4 9 8 11 4-2 8-5 8-11V5ZM8.5 12l2.5 2.5 4.5-5',
  terminal: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM7 9l3 3-3 3m6 0h4',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  back: 'M20 12H4m7 7-7-7 7-7',
  history: 'M3 4v5h5M3.8 9a9 9 0 1 1 .4 7M12 7v5l3 2',
  chat: 'M21 11.5a9 9 0 0 1-9 9 11 11 0 0 1-4.5-1L3 21l1.2-5A9 9 0 1 1 21 11.5ZM8 10h8m-8 4h5',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 0 1 6 0c0 3-3 2-3 5m0 3v.1',
  info: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM12 11v5m0-9v.3',
  check: 'm5 12 4.5 4.5L19 7',
  sliders: 'M4 7h4m4 0h8M4 17h9m4 0h3M8 5h4v4H8zm5 10h4v4h-4z',
  edit: 'm14 6 4 4m-1-7a2 2 0 0 1 3 3L8 19l-5 1 1-5Zm-4 17h8',
  play: 'M7 4v16l13-8Z',
  send: 'M12 20V4M5 11l7-7 7 7',
  stop: 'M6 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z',
  panel: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16',
  monitor: 'M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm8 13v4m-4 0h8',
  refresh: 'M21 4v6h-6M3 20v-6h6M4 8a9 9 0 0 1 17 2M3 14a9 9 0 0 0 17 2',
  chevron: 'm6 9 6 6 6-6',
  key: 'M22 8a6 6 0 0 1-8 6l-3 3H8v3H5v2H2v-5l8-8a6 6 0 1 1 12-1Zm-5-1v1',
  link: 'm9 15 6-6M8 11l-3 3a4 4 0 0 0 5 6l4-4M10 8l4-4a4 4 0 0 1 6 6l-3 3',
}
export type IconName = keyof typeof paths

export function Icon({ name, size = 17 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d={paths[name]} /></svg>
}

export function Brand() {
  return <div className="brand"><svg width="31" height="31" viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <path d="M3 25V7l13 16L29 7v18" stroke="currentColor" strokeWidth="4.5" strokeLinejoin="round" />
    <path d="m11 7 5-5 5 5-5 5Z" fill="#52d8aa" /></svg>MuAgents<span>v0.1</span></div>
}

export function Diagram() {
  return <svg viewBox="0 0 300 114" className="diagram" aria-hidden="true">
    <defs>
      <pattern id="dots" width="12" height="12" patternUnits="userSpaceOnUse">
        <circle cx="6" cy="6" r=".85" fill="#aed9cd" />
      </pattern>
      <linearGradient id="face" x1="0" y1="0" x2="0.75" y2="1">
        <stop stopColor="#f2fff8"/><stop offset="1" stopColor="#91e2c5"/>
      </linearGradient>
      <g id="node" stroke="#277d68" strokeWidth="1.4" strokeLinejoin="round">
        <path d="m-16 0 16 9 16-9v7l-16 9-16-9Z" fill="#b0ecda" />
        <path d="m-16 0 16-9 16 9-16 9Z" fill="white" />
        <circle cy="0" r="3" stroke="none" fill="#2c987c" />
      </g>
    </defs>
    <path fill="url(#dots)" d="M0 0h300v114H0z"/>
    <g stroke="#499f85" fill="none" strokeWidth="1.35">
      <path d="M57 36h32l45 26m109-26h-32l-45 26M57 83h20l40-23M243 83h-20l-40-23"/>
      <path strokeDasharray="3 4" d="M0 57h23l32-21M300 57h-23l-32-21M150 72v42M53 114V90m194 24V90"/>
    </g>
    <use href="#node" x="53" y="34"/><use href="#node" x="247" y="34"/>
    <use href="#node" x="53" y="81"/><use href="#node" x="247" y="81"/>
    <g transform="translate(150 46)" stroke="#126650" strokeWidth="1.75" strokeLinejoin="round">
      <path fill="#a2ebd1" d="m-47 23 47 26 47-26v-8L0-10l-47 25Z"/>
      <path fill="#e3fff6" d="m-47 15 47-26 47 26-47 26Z"/>
      <path fill="#33987e" d="M-47 0 0-26 47 0v9L0 35-47 9Z"/>
      <path fill="url(#face)" d="M-47 0 0-26 47 0 0 26Z"/>
      <path strokeWidth="3.5" strokeLinecap="round" fill="none" d="m-10-6-10 6 10 6m20-12 10 6-10 6M5-10-5 10" />
      <path stroke="#c6fae9" strokeLinecap="round" d="m22 18 12-6"/>
    </g>
  </svg>
}

export function Dialog({ title, close, busy = false, children }: {
  title: string; close: () => void; busy?: boolean; children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog ref={dialog} aria-labelledby="dialog-title" onCancel={event => {
    event.preventDefault()
    if (!busy) close()
  }}>
    <div className="dialog-top row">
      <h2 id="dialog-title">{title}</h2>
      <button type="button" className="icon" disabled={busy} aria-label="关闭" onClick={close}><Icon name="close" /></button>
    </div>
    {children}
  </dialog>
}

export function AccessHelp() {
  return <div className="help">
    <h3>重新打开本机入口</h3>
    <p>使用启动服务的系统用户，在 MuAgents 目录另开终端执行 <code>npm start</code>。打开新链接即可继续使用原服务。</p>
    <p>每条链接仅可使用一次，60 秒内有效。请勿分享链接或把它写入日志。</p>
  </div>
}
