import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { startBeacon } from './utils/beacon.ts'

// 사용 신호(방문·검색·상세·바깥 클릭·화면 오류). 화면보다 먼저 켜야 첫 그리기에서 난 오류도 잡는다
startBeacon()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
