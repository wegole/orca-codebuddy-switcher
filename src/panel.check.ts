import { defineCheck } from 'orca/testing'

const SAFE_EMPTY_SETTINGS = {
  vaultPath: '__orca_check_nonexistent_vault__.json',
  authFilePath: '__orca_check_nonexistent_auth__.info',
  autoScanMinutes: 0,
  syncLaunchEnv: true,
  hookDoctorEnabled: false,
  agySwitcherEnabled: false,
  agyVaultPath: '__orca_check_nonexistent_agy_vault__.json',
  ccSwitchAgyVaultPath: '__orca_check_nonexistent_cc_agy__.json'
}

export default defineCheck({
  empty: {
    settings: SAFE_EMPTY_SETTINGS
  },
  cachedCredits: {
    settings: SAFE_EMPTY_SETTINGS,
    storage: {
      lastScanAt: 1796550000000,
      creditsCache: {
        'demo-cn@www.codebuddy.cn': {
          total: 1630.95,
          planName: '体验版',
          isPaid: false,
          baseRemain: 500,
          baseTotal: 500,
          bonusRemain: 1130.95,
          bonusTotal: 3129,
          packageCount: 2,
          queriedAt: 1796550000000,
          status: 'ok'
        }
      }
    }
  }
})
