const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middleware/auth');
const { requireRole } = require('../middleware/roleAuth');
const { leadValidation } = require('../utils/validators');
const { upload } = require('../config/uploadConfig');
const {
  createLead,
  getAllLeads,
  updateLead,
  deleteLead,
  getTodayFollowUps,
  assignLead,
  bulkAssignLeads,
  assignImportedLeads
} = require('../controllers/leadController');
const { importLeads } = require('../controllers/importController');
const { exportLeads } = require('../controllers/exportController');

// All lead routes require authentication
router.use(verifyToken);

// GET /api/leads/today - Get today's follow-ups (must be before /:id route)
router.get('/today', getTodayFollowUps);

// GET /api/leads/export - Export all leads as XLSX (Admin only, must be before /:id)
router.get('/export', requireRole('Admin'), exportLeads);

// PUT /api/leads/assign/:leadId - Assign lead to agent (Admin only, must be before /:id route)
router.put('/assign/:leadId', requireRole('Admin'), assignLead);

// PUT /api/leads/bulk-assign - Bulk assign leads to an agent (Admin only)
router.put('/bulk-assign', requireRole('Admin'), bulkAssignLeads);

// POST /api/leads/assign-imported - Assign imported leads to an agent (Admin only)
router.post('/assign-imported', requireRole('Admin'), assignImportedLeads);

// POST /api/leads/import - Bulk import leads from Excel (Admin only)
router.post('/import', requireRole('Admin'), upload.single('file'), importLeads);

// POST /api/leads - Create new lead
router.post('/', leadValidation, createLead);

// GET /api/leads - Get all leads
router.get('/', getAllLeads);

// PUT /api/leads/:id - Update lead
router.put('/:id', leadValidation, updateLead);

// DELETE /api/leads/:id - Delete lead
router.delete('/:id', deleteLead);

module.exports = router;
