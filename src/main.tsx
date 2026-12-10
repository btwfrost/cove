import { createRoot } from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing.');

createRoot(container).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
