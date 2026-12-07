// src/App.jsx
import { Routes, Route, Navigate } from "react-router-dom";
import RepoChooser from "./routes/RepoChooser.jsx";
import TADashboard from "./routes/TADashboard.jsx";

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<RepoChooser />} />
      <Route path="/:assignment/:student" element={<TADashboard />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
