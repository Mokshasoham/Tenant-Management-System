import mongoose from 'mongoose';
import Review from '../models/Review.js';
import Property from '../models/Property.js';
import Booking from '../models/Booking.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import { normalizePagination } from '../utils/paginationHelper.js';

/**
 * Synchronize Property rating average and total reviewCount
 * via an in-database MongoDB aggregation pipeline with optimistic
 * monotonic generation token protection against concurrent out-of-order writes.
 *
 * @param {string|mongoose.Types.ObjectId} propertyId
 * @returns {Promise<{ rating: number, reviewCount: number, superseded: boolean, version: number }>}
 */
export async function syncPropertyRating(propertyId) {
    if (!propertyId) throw new AppError('Property ID is required', 400);
    const targetPropertyId = mongoose.Types.ObjectId.isValid(String(propertyId))
        ? new mongoose.Types.ObjectId(String(propertyId))
        : propertyId;

    // 1. Atomically allocate a monotonic synchronization token
    const propDoc = await Property.findByIdAndUpdate(
        targetPropertyId,
        { $inc: { ratingSyncVersion: 1 } },
        { new: true, select: 'ratingSyncVersion' }
    );
    if (!propDoc) {
        throw new AppError('Property not found', 404);
    }
    const syncVersion = propDoc.ratingSyncVersion;

    // 2. Compute authoritative in-database aggregates
    const stats = await Review.aggregate([
        { $match: { property: targetPropertyId } },
        {
            $group: {
                _id: '$property',
                avgRating: { $avg: '$rating' },
                reviewCount: { $sum: 1 },
            },
        },
    ]);

    const reviewCount = stats[0]?.reviewCount || 0;
    const avg = stats[0]?.avgRating ? Math.round(stats[0].avgRating * 10) / 10 : 0;

    // 3. Persist conditional on exact allocated version token
    const updateResult = await Property.updateOne(
        {
            _id: targetPropertyId,
            ratingSyncVersion: syncVersion,
        },
        {
            $set: {
                rating: avg,
                reviewCount,
            },
        }
    );

    const superseded = Boolean(updateResult && updateResult.matchedCount === 0);

    return { rating: avg, reviewCount, superseded, version: syncVersion };
}

// POST /api/reviews — create review (tenant only, after completed booking)
export const createReview = asyncHandler(async (req, res) => {
    const { propertyId, rating, comment, cleanliness, location, value, communication, bookingId } = req.body;

    // Check for existing review by this user for this property
    const existing = await Review.findOne({ property: propertyId, author: req.user.userId });
    if (existing) throw new AppError('You have already reviewed this property', 400);

    const review = await Review.create({
        property: propertyId,
        author: req.user.userId,
        booking: bookingId,
        rating,
        comment,
        cleanliness,
        location,
        value,
        communication,
        verifiedStay: !!bookingId,
    });

    // Update property rating average via database-side aggregation
    await syncPropertyRating(propertyId);

    res.status(201).json({ success: true, data: review });
});

export const addReview = createReview;

// GET /api/reviews/property/:propertyId
export const getPropertyReviews = asyncHandler(async (req, res) => {
    const { propertyId } = req.params;
    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const filter = { property: propertyId || req.params.propertyId };
    const [reviews, total] = await Promise.all([
        Review.find(filter)
            .populate('author', 'firstName lastName')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit),
        Review.countDocuments(filter)
    ]);

    return res.status(200).json({
        success: true,
        data: reviews,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    });
});

export const getReviewsForProperty = getPropertyReviews;

// PUT /api/reviews/:id/reply — manager replies
export const replyToReview = asyncHandler(async (req, res) => {
    const review = await Review.findById(req.params.id).populate('property');
    if (!review) throw new AppError('Review not found', 404);

    // Only manager/owner of property can reply
    const property = review.property;
    const isManager = property.manager?.toString() === req.user.userId || property.owner?.toString() === req.user.userId;
    if (!isManager && req.user.role !== 'admin') throw new AppError('Not authorized', 403);

    review.managerReply = { text: req.body.text, repliedAt: new Date() };
    await review.save();

    res.status(200).json({ success: true, data: review });
});

// DELETE /api/reviews/:id
export const deleteReview = asyncHandler(async (req, res) => {
    const review = await Review.findById(req.params.id);
    if (!review) throw new AppError('Review not found', 404);
    if (review.author.toString() !== req.user.userId && req.user.role !== 'admin') {
        throw new AppError('Not authorized', 403);
    }
    const propertyId = review.property;
    await review.deleteOne();

    if (propertyId) {
        await syncPropertyRating(propertyId);
    }

    res.status(200).json({ success: true, message: 'Review deleted' });
});

// POST /api/reviews/:id/helpful
export const markHelpful = asyncHandler(async (req, res) => {
    const review = await Review.findById(req.params.id);
    if (!review) throw new AppError('Review not found', 404);

    const idx = review.helpful.indexOf(req.user.userId);
    if (idx > -1) {
        review.helpful.splice(idx, 1);
    } else {
        review.helpful.push(req.user.userId);
    }
    review.helpfulCount = review.helpful.length;
    await review.save();

    res.status(200).json({ success: true, data: { helpful: review.helpful.length } });
});
