import './recordingPage.css';
import { mountRecordingTemplate } from './mount';

const container = document.getElementById('root');
if (!container) throw new Error('recording template: the #root element is missing');
mountRecordingTemplate(container, { search: window.location.search });
