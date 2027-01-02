import mongoose from 'mongoose';

const subscriptionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    role: {
      type: String,
      enum: ['tenant', 'manager', 'admin'],
      required: true,
      default: 'tenant',
      index: true,
    },
    planId: {
      type: String,
      required: true,
      default: 'free', // 'free' | 'plus' | 'pro' for tenant; 'starter' | 'plus' | 'pro' for manager
    },
    planName: {
      type: String,
      required: true,
      default: 'TMS Resident Free',
    },
    status: {
      type: String,
      enum: ['active', 'past_due', 'canceled', 'expired', 'trialing'],
      default: 'active',
      index: true,
    },
    price: {
      type: Number,
      default: 0,
    },
    billingCycle: {
      type: String,
      enum: ['monthly', 'yearly'],
      default: 'monthly',
    },
    maxLeases: {
      type: Number,
      default: 2, // For tenant plans
    },
    maxProperties: {
      type: Number,
      default: 3, // For manager plans
    },
    startedAt: {
      type: Date,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
    },
    autoRenew: {
      type: Boolean,
      default: true,
    },
    pendingOrderId: {
      type: String,
      index: true,
    },
    pendingPlanId: String,
    pendingBillingCycle: String,
    razorpayOrderId: String,
    razorpayPaymentId: String,
    razorpaySignature: String,
    lastPaymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
    },
    features: [String],
    metadata: mongoose.Schema.Types.Mixed,
    lockId: mongoose.Schema.Types.ObjectId,
    lockedAt: Date,
  },
  {
    timestamps: true,
  }
);

subscriptionSchema.index({ user: 1, role: 1 });
subscriptionSchema.index({ status: 1, expiresAt: 1 });

export default mongoose.model('Subscription', subscriptionSchema);

