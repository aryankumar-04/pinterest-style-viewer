import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { VideoMuteProvider } from './context/VideoMuteContext';
import './index.css';
import App from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <VideoMuteProvider>
      <App />
    </VideoMuteProvider>
  </StrictMode>,
);
