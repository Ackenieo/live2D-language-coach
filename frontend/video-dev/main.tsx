import { createRoot } from 'react-dom/client';
import { VideoAnalysisPage } from '../src/pages/VideoAnalysisPage.tsx';
import '../src/index.css';

const root = document.getElementById('root');
if (!root) throw new Error('Root element #root not found');

createRoot(root).render(<VideoAnalysisPage showBackLink={false} allowReplay allowModelLog />);
