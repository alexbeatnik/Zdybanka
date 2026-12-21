import { recordVoice } from './components/voice.js';

const bridge = window.zdybankaVoice;
bridge?.begin((dark) => {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  let result = null;
  const finish = (error) => bridge.finish(error ? { error } : result);
  recordVoice(document.body, async ({ file, duration }) => {
    result = { bytes: await file.arrayBuffer(), type: file.type, duration };
  }, finish).catch((e) => finish(e.message));
});
