import { Router } from 'express';
import { authenticate, requireAdmin, requireNotInMaintenance } from '../middleware/auth';
import {
  acceptCreditCondition,
  convertMyCoins,
  createCreditRequest,
  getMyBankState,
  getTodayRates,
  repayCredit,
  submitCreditProof,
} from '../controllers/bank.controller';
import {
  adjustUserCoinBalance,
  approveCreditRequest,
  decideCreditDisbursement,
  getAdminBankOverview,
  getAdminUserBankHistory,
  listAdminCreditRequests,
  listAdminTransactions,
  listAdminUsersWithBank,
  refreshRatesNow,
  rejectCreditRequest,
  runSettlementNow,
  setCreditCondition,
} from '../controllers/bank-admin.controller';

const router = Router();

// Student & authenticated bank endpoints
router.get('/me', authenticate, requireNotInMaintenance, getMyBankState);
router.get('/rates', authenticate, requireNotInMaintenance, getTodayRates);
router.post('/convert', authenticate, requireNotInMaintenance, convertMyCoins);
router.post('/credits', authenticate, requireNotInMaintenance, createCreditRequest);
router.post('/credits/:id/respond', authenticate, requireNotInMaintenance, acceptCreditCondition);
router.post('/credits/:id/accept-condition', authenticate, requireNotInMaintenance, acceptCreditCondition);
router.post('/credits/:id/submit-proof', authenticate, requireNotInMaintenance, submitCreditProof);
router.post('/credits/:id/repay', authenticate, requireNotInMaintenance, repayCredit);

// Admin bank management endpoints
router.get('/admin/overview', authenticate, requireAdmin, getAdminBankOverview);
router.get('/admin/users', authenticate, requireAdmin, listAdminUsersWithBank);
router.get('/admin/users/:userId/history', authenticate, requireAdmin, getAdminUserBankHistory);
router.post('/admin/users/:userId/adjust', authenticate, requireAdmin, adjustUserCoinBalance);
router.get('/admin/credits', authenticate, requireAdmin, listAdminCreditRequests);
router.post('/admin/credits/:id/approve', authenticate, requireAdmin, approveCreditRequest);
router.post('/admin/credits/:id/reject', authenticate, requireAdmin, rejectCreditRequest);
router.post('/admin/credits/:id/condition', authenticate, requireAdmin, setCreditCondition);
router.post('/admin/credits/:id/decide-disbursement', authenticate, requireAdmin, decideCreditDisbursement);
router.get('/admin/transactions', authenticate, requireAdmin, listAdminTransactions);
router.post('/admin/rates/refresh', authenticate, requireAdmin, refreshRatesNow);
router.post('/admin/settle', authenticate, requireAdmin, runSettlementNow);

export default router;
