// Mongoose models for the Ensō Rewards loyalty program.
const crypto = require('crypto');
const mongoose = require('mongoose');

const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');

// 10-digit card number, shown under the barcode and typed in by staff when a
// camera scan isn't possible. Not a secret: earning still needs a logged-in
// staff member, so knowing someone's number doesn't let you spend their points.
function generateCardNumber() {
    let n = '';
    while (n.length < 10) n += crypto.randomInt(0, 10);
    return n.replace(/^0/, String(crypto.randomInt(1, 10)));
}

const DEFAULT_REWARDS = [
    { name: 'Complimentary Dessert', description: 'Any dessert from the kitchen menu', cost: 100 },
    { name: 'Signature Cocktail', description: 'Any cocktail from our bar menu', cost: 150 },
    { name: '$30 Off Your Check', description: 'Applied to food & beverage, before tax and tip', cost: 300 },
    { name: 'Omakase Table Tasting', description: 'One 14-course Table Tasting', cost: 850 }
];

const DEFAULT_TERMS = [
    'Earn points on the pre-tax, pre-tip food and beverage subtotal.',
    'Show your card before paying to earn. Points cannot be added retroactively.',
    'One reward per visit. Rewards have no cash value and cannot be combined with other offers.',
    'Points expire after 12 months without a visit.',
    'Ensō no Sato may change or end the program at any time.'
].join('\n');

const memberSchema = new mongoose.Schema({
    cardNumber: { type: String, required: true, unique: true, default: generateCardNumber },
    // Apple Wallet identity: serialNumber identifies the pass, authToken authenticates
    // the device's calls to our web service.
    serialNumber: { type: String, required: true, unique: true, default: () => crypto.randomUUID() },
    authToken: { type: String, required: true, default: () => randomToken(24) },
    // Secret in the member's personal card link (/rewards/card.html#t=...).
    accessToken: { type: String, required: true, unique: true, default: () => randomToken(24) },

    firstName: { type: String, required: true, trim: true, maxlength: 60 },
    lastName: { type: String, default: '', trim: true, maxlength: 60 },
    phone: { type: String, required: true, unique: true }, // digits only, e.g. 16315551234
    email: { type: String, default: '', trim: true, lowercase: true, maxlength: 120 },
    birthday: { type: String, default: '' }, // MM-DD, no year collected
    marketingOptIn: { type: Boolean, default: false },

    points: { type: Number, default: 0, min: 0 },
    lifetimePoints: { type: Number, default: 0 },
    visits: { type: Number, default: 0 },
    lastVisitAt: { type: Date },
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },

    // Shown on the pass and in the lock-screen notification when it changes.
    lastActivity: { type: String, default: '' },
    passUpdatedAt: { type: Date, default: Date.now },
    googleObjectSaved: { type: Boolean, default: false }
}, { timestamps: true });

memberSchema.index({ lastName: 1, firstName: 1 });

const transactionSchema = new mongoose.Schema({
    member: { type: mongoose.Schema.Types.ObjectId, ref: 'RewardsMember', required: true, index: true },
    type: { type: String, enum: ['earn', 'redeem', 'adjust', 'bonus', 'void'], required: true },
    points: { type: Number, required: true }, // signed
    amountCents: { type: Number, default: 0 },
    rewardId: { type: String, default: '' },
    rewardName: { type: String, default: '' },
    receiptRef: { type: String, default: '', trim: true },
    note: { type: String, default: '', maxlength: 300 },
    staffId: { type: String, default: '' },
    staffName: { type: String, default: '' },
    voided: { type: Boolean, default: false },
    voidOf: { type: mongoose.Schema.Types.ObjectId }
}, { timestamps: true });

transactionSchema.index({ createdAt: -1 });
// One credit per check: the same receipt can't be earned on twice.
transactionSchema.index(
    { receiptRef: 1 },
    { unique: true, partialFilterExpression: { type: 'earn', receiptRef: { $gt: '' } } }
);

// Apple Wallet device registrations (one row per device per pass).
const passRegistrationSchema = new mongoose.Schema({
    deviceLibraryIdentifier: { type: String, required: true },
    pushToken: { type: String, required: true },
    passTypeIdentifier: { type: String, required: true },
    serialNumber: { type: String, required: true, index: true }
}, { timestamps: true });
passRegistrationSchema.index({ deviceLibraryIdentifier: 1, serialNumber: 1 }, { unique: true });

const rewardSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, default: '', maxlength: 200 },
    cost: { type: Number, required: true, min: 1 },
    active: { type: Boolean, default: true }
});

const settingsSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    enabled: { type: Boolean, default: true },
    programName: { type: String, default: 'Ensō Rewards' },
    pointsPerDollar: { type: Number, default: 1, min: 0 },
    welcomeBonus: { type: Number, default: 25, min: 0 },
    maxBillDollars: { type: Number, default: 1500, min: 1 },
    maxEarnsPerDay: { type: Number, default: 3, min: 1 },
    rewards: { type: [rewardSchema], default: () => DEFAULT_REWARDS },
    terms: { type: String, default: DEFAULT_TERMS }
});

const staffSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 40 },
    pinHash: { type: String, required: true },
    active: { type: Boolean, default: true },
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date }
}, { timestamps: true });


// Avoid OverwriteModelError when the module is re-required (tests, hot reload).
const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

module.exports = {
    Member: model('RewardsMember', memberSchema),
    Transaction: model('RewardsTransaction', transactionSchema),
    PassRegistration: model('RewardsPassRegistration', passRegistrationSchema),
    Settings: model('RewardsSettings', settingsSchema),
    Staff: model('RewardsStaff', staffSchema),
    randomToken,
    DEFAULT_REWARDS
};
