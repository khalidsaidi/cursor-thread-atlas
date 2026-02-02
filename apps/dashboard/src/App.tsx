import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import Dashboard from '@/routes/Dashboard';
import Marketing from '@/routes/Marketing';

const router = createBrowserRouter([
  { path: '/', element: <Marketing /> },
  { path: '/app', element: <Dashboard /> },
]);

function App() {
  return <RouterProvider router={router} />;
}

export default App;
