import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import {
  listLeaveTypes,
  createLeave,
  createLeaveByAdmin,
  getMyLeaves,
  getAllLeaves,
  getPendingLeaves,
  getLeaveById,
  approveLeave,
  rejectLeave,
  cancelLeave,
  editLeave,
  setCertificate,
} from '../controllers/leaves.controller';

const router = Router();

// Todas requieren autenticación (JWT o API key)
router.use(authenticateToken);

// Tipos de licencia (regla fuente única)
router.get('/types', listLeaveTypes);

// CRUD / consultas
router.post('/', createLeave);
router.post('/admin', createLeaveByAdmin);
router.get('/me', getMyLeaves);
router.get('/pending', getPendingLeaves);
router.get('/all', getAllLeaves);
router.get('/:id', getLeaveById);

// Transiciones
router.put('/:id/approve', approveLeave);
router.put('/:id/reject', rejectLeave);
router.put('/:id/cancel', cancelLeave);
router.put('/:id/certificate', setCertificate);
router.put('/:id', editLeave);

export default router;
