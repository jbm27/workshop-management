export const config = {
  port: process.env.PORT || 3001,
  /**
   * Features that are built but switched off. Tips for mechanics (customer portal "Say thank you",
   * office confirm, Team Stats / weekly report figures) are off until James decides what's needed.
   * Turn on with FEATURE_TIPS=1 (and FEATURES.tips in client/src/utils/features.js).
   */
  features: {
    tips: process.env.FEATURE_TIPS === '1',
  },
  /** Base URL of this API (no trailing slash). Used for LPO verification QR links; set in production e.g. https://your-app.up.railway.app */
  publicBaseUrl: (() => {
    const raw = String(process.env.PUBLIC_BASE_URL || '').trim();
    if (raw) return raw.replace(/\/+$/, '');
    const port = process.env.PORT || 3001;
    return `http://localhost:${port}`;
  })(),
  company: {
    name: 'The Chequered Flag',
    legalName: 'THE CHEQUERED FLAG LTD',
    address: 'P.O Box 14483 Nairobi 00800',
    vatRegistration: '0021870Z',
    pin: 'P000608228X',
    phone: '+254733514965',
    email: 'reception@chequeredflag.co.ke',
    bank: {
      name: 'STANDARD CHARTERED BANK',
      branch: 'KAREN',
      accountNumber: '0102033958502',
      swiftCode: 'SCBLKENXXXX',
    },
    mpesa: {
      tillNumber: '211143',
    },
    paymentTerms: '60% deposit, balance upon collection',
    validityDays: 15,
  },
};
