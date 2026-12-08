// Served only by the test Vite server; never imported by the application entry.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { useMatchmaking } from '../../src/matchmaking/useMatchmaking.js';
import MatchmakingPanel from '../../src/matchmaking/MatchmakingPanel.jsx';
import '../../src/styles.css';

const params = new URLSearchParams(location.search);
const apiUrl = params.get('api');
const userId = params.get('user');
let root;
function Subject() {
  const view = useMatchmaking({ apiUrl, authStatus: 'authenticated', userId });
  window.unit65View = view;
  return <MatchmakingPanel matchmaking={view} />;
}
window.unit65Lifecycle = {
  mount() {
    root = createRoot(document.getElementById('root'));
    root.render(<React.StrictMode><Subject /></React.StrictMode>);
  },
  unmount() { root.unmount(); }
};
window.unit65Lifecycle.mount();
