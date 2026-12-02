function buildListingQuery({ status, sellerId, category, userType, search } = {}) {
  const query = {};

  if (status && status !== 'all') query.status = status;
  if (sellerId) query.sellerId = sellerId;
  if (category && category !== 'all') query.category = category;
  if (userType && userType !== 'all') query.userType = userType;

  if (search) {
    query.$or = [
      { title: { $regex: search, $options: 'i' } },
      { sellerName: { $regex: search, $options: 'i' } },
      { sellerEmail: { $regex: search, $options: 'i' } },
    ];
  }

  return query;
}

module.exports = {
  buildListingQuery,
};
