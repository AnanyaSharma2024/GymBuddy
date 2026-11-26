
const mongoose = require('mongoose');
const User = require('../../models/User');
const BuddyRequest = require('../../models/BuddyRequest');
const ApiError = require('../../utils/apiError');
const { distanceKm, isValidCoordinates } = require('../../utils/geo');
const { computeCompatibility } = require('./scoring.service');
const notificationsService = require('../notifications/notifications.service');

const MAX_CANDIDATES_SCANNED = 100;
const DEFAULT_RADIUS_KM = 25;

// Returns recommended users, excluding self, blocked users and accepted connections.
async function getRecommendations(userId, { radiusKm = DEFAULT_RADIUS_KM, limit = 20 } = {}) {
  const me = await User.findById(userId);
  if (!me) throw ApiError.notFound('User not found');

  const blockedByOthers = await User.find({
    blockedUsers: me._id,
  }).select('_id').lean();

  const acceptedRequests = await BuddyRequest.find({
    status: 'accepted',
    $or: [
      { sender: me._id },
      { recipient: me._id },
    ],
  }).select('sender recipient').lean();

  const connectedUserIds = acceptedRequests.map((request) => (
    request.sender.toString() === me._id.toString()
      ? request.recipient.toString()
      : request.sender.toString()
  ));

  const excludedIds = new Set([
    me._id.toString(),
    ...(me.blockedUsers || []).map((id) => id.toString()),
    ...blockedByOthers.map((user) => user._id.toString()),
    ...connectedUserIds,
  ]);

  const baseQuery = {
    _id: mongoose.trusted({
      $nin: Array.from(excludedIds),
    }),
    accountStatus: 'active',
    $and: [
      {
        $or: [
          { 'privacy.allowBuddyRequests': true },
          {
            'privacy.allowBuddyRequests': mongoose.trusted({
              $exists: false,
            }),
          },
        ],
      },
      {
        $or: [
          { 'privacy.showProfile': true },
          {
            'privacy.showProfile': mongoose.trusted({
              $exists: false,
            }),
          },
        ],
      },
    ],
  };

  let candidates;

  if (me.location?.coordinates && isValidCoordinates(me.location.coordinates)) {
    candidates = await User.find({
      ...baseQuery,
      location: {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: me.location.coordinates,
          },
          $maxDistance: radiusKm * 1000,
        },
      },
    }).limit(MAX_CANDIDATES_SCANNED);
  } else {
    candidates = await User.find({
      ...baseQuery,
      $or: [
        { city: me.city },
        { gym: me.gym },
      ],
    }).limit(MAX_CANDIDATES_SCANNED);
  }

  const scored = candidates.map((candidate) => {
    let dist = null;

    if (
      me.location?.coordinates &&
      candidate.location?.coordinates &&
      isValidCoordinates(me.location.coordinates) &&
      isValidCoordinates(candidate.location.coordinates)
    ) {
      dist = distanceKm(me.location.coordinates, candidate.location.coordinates);
    }

    const { compatibilityScore, commonFactors } = computeCompatibility(
      me,
      candidate,
      dist
    );

    return {
      user: candidate,
      distance: dist,
      compatibilityScore,
      commonFactors,
    };
  });

  scored.sort((a, b) => b.compatibilityScore - a.compatibilityScore);

  return scored.slice(0, limit).map(({
    user,
    distance,
    compatibilityScore,
    commonFactors,
  }) => user.toPublicJSON({
    distance: distance !== null
      ? require('../../utils/geo').toApproximateDistance(distance)
      : undefined,
    compatibilityScore,
    commonFactors,
  }));
}

// Send a buddy request or reuse a previous cancelled/rejected request.
async function sendRequest(senderId, recipientId) {
  if (senderId === recipientId) {
    throw ApiError.badRequest('You cannot send a buddy request to yourself');
  }

  const [sender, recipient] = await Promise.all([
    User.findById(senderId),
    User.findById(recipientId),
  ]);

  if (!sender) throw ApiError.notFound('User not found');

  if (!recipient || recipient.accountStatus !== 'active') {
    throw ApiError.notFound('User not found');
  }

  if (
    recipient.blockedUsers?.some((id) => id.toString() === senderId) ||
    sender.blockedUsers?.some((id) => id.toString() === recipientId)
  ) {
    throw ApiError.forbidden('Unable to send request to this user');
  }

  if (recipient.privacy?.allowBuddyRequests === false) {
    throw ApiError.forbidden('This user is not accepting buddy requests');
  }

  // Check if the recipient has already sent a pending request.
  const reverse = await BuddyRequest.findOne({
    sender: recipientId,
    recipient: senderId,
    status: 'pending',
  });

  if (reverse) {
    throw ApiError.conflict(
      'This user has already sent you a request - respond to that instead'
    );
  }

  let dist = null;

  if (sender.location?.coordinates && recipient.location?.coordinates) {
    dist = distanceKm(sender.location.coordinates, recipient.location.coordinates);
  }

  const { compatibilityScore } = computeCompatibility(sender, recipient, dist);

  // Find an earlier request between the same users.
  const existing = await BuddyRequest.findOne({
    sender: senderId,
    recipient: recipientId,
  });

  let request;

  if (existing) {
    if (['pending', 'accepted'].includes(existing.status)) {
      throw ApiError.conflict(
        'A request already exists between you and this user'
      );
    }

    // Reuse the old record to respect the unique database index.
    existing.status = 'pending';
    existing.respondedAt = undefined;
    existing.compatibilityScoreAtRequest = compatibilityScore;

    request = await existing.save();
  } else {
    request = await BuddyRequest.create({
      sender: senderId,
      recipient: recipientId,
      compatibilityScoreAtRequest: compatibilityScore,
    });
  }

  await notificationsService.notify(recipientId, {
    type: 'buddy_request',
    title: 'New buddy request',
    body: `${sender.name} wants to be your gym buddy`,
    data: {
      requestId: request._id.toString(),
    },
  });

  return request;
}

async function respondToRequest(requestId, userId, action) {
  const request = await BuddyRequest.findById(requestId);

  if (!request) throw ApiError.notFound('Request not found');

  if (request.recipient.toString() !== userId) {
    throw ApiError.forbidden('You are not authorized to respond to this request');
  }

  if (request.status !== 'pending') {
    throw ApiError.conflict('This request is no longer pending');
  }

  request.status = action;
  request.respondedAt = new Date();

  await request.save();

  if (action === 'accepted') {
    const recipient = await User.findById(userId);

    await notificationsService.notify(request.sender.toString(), {
      type: 'buddy_request_accepted',
      title: 'Buddy request accepted',
      body: `${recipient.name} accepted your buddy request`,
      data: {
        requestId: request._id.toString(),
      },
    });
  }

  return request;
}

async function cancelRequest(requestId, userId) {
  const request = await BuddyRequest.findById(requestId);

  if (!request) throw ApiError.notFound('Request not found');

  if (request.sender.toString() !== userId) {
    throw ApiError.forbidden('You are not authorized to cancel this request');
  }

  if (request.status !== 'pending') {
    throw ApiError.conflict('Only pending requests can be cancelled');
  }

  request.status = 'cancelled';
  request.respondedAt = new Date();

  await request.save();

  return request;
}

async function unmatch(userId, otherUserId) {
  const result = await BuddyRequest.findOneAndUpdate(
    {
      status: 'accepted',
      $or: [
        { sender: userId, recipient: otherUserId },
        { sender: otherUserId, recipient: userId },
      ],
    },
    {
      status: 'cancelled',
      respondedAt: new Date(),
    }
  );

  if (!result) {
    throw ApiError.notFound('No active buddy connection found with this user');
  }
}

async function listMyRequests(
  userId,
  { direction = 'incoming', status, page = 1, limit = 20 }
) {
  const query = direction === 'incoming'
    ? { recipient: userId }
    : { sender: userId };

  if (status) query.status = status;

  const skip = (page - 1) * limit;

  const [requests, total] = await Promise.all([
    BuddyRequest.find(query)
      .populate('sender', 'name profileImage city gym fitnessGoal experienceLevel')
      .populate('recipient', 'name profileImage city gym fitnessGoal experienceLevel')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),

    BuddyRequest.countDocuments(query),
  ]);

  return {
    requests,
    total,
    page,
    limit,
  };
}

async function listMyConnections(userId) {
  const connections = await BuddyRequest.find({
    status: 'accepted',
    $or: [
      { sender: userId },
      { recipient: userId },
    ],
  })
    .populate('sender', 'name profileImage city gym fitnessGoal experienceLevel privacy')
    .populate('recipient', 'name profileImage city gym fitnessGoal experienceLevel privacy')
    .sort({ respondedAt: -1 });

  return connections.map((connection) => {
    const buddy = connection.sender._id.toString() === userId
      ? connection.recipient
      : connection.sender;

    return {
      connectionId: connection._id,
      user: buddy.toPublicJSON(),
      connectedAt: connection.respondedAt,
    };
  });
}

module.exports = {
  getRecommendations,
  sendRequest,
  respondToRequest,
  cancelRequest,
  unmatch,
  listMyRequests,
  listMyConnections,
};
