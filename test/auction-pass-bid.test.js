const { app, request, createAdmin, createAuctionUser, createUser, createLiveAuction } = require('./helpers/factory');
const settings = require('../src/services/settings.service');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const { AUCTION_STATUS, BID_STATUS } = require('../src/constants/auctionEnums');

const asAdmin = (token) => ({
  post: (p) => request(app).post(p).set('Authorization', `Bearer ${token}`),
});

const passBid = (token, id) => asAdmin(token).post(`/api/v1/admin/auctions/${id}/pass-bid`);

describe('admin pass-bid / restore-expired', () => {
  it('passes a PAYMENT_PENDING device down to the next bidder', async () => {
    await settings.update({ auctionSecondChanceEnabled: true });
    const { token } = await createAdmin();
    const seller = await createAuctionUser();
    const winner = await createUser();
    const next = await createUser();
    const auction = await createLiveAuction(seller.user._id, {
      status: AUCTION_STATUS.PAYMENT_PENDING,
      sellerType: 'PLATFORM',
    });
    const winnerBid = await Bid.create({
      auctionId: auction._id,
      bidderId: winner.user._id,
      amountPaise: 1200000,
      status: BID_STATUS.WON,
    });
    await Bid.create({
      auctionId: auction._id,
      bidderId: next.user._id,
      amountPaise: 1100000,
      status: BID_STATUS.LOST,
    });
    await Auction.updateOne(
      { _id: auction._id },
      {
        $set: {
          winnerId: winner.user._id,
          winningBidId: winnerBid._id,
          salePricePaise: 1200000,
          currentBidId: winnerBid._id,
          currentBidderId: winner.user._id,
          currentBidPaise: 1200000,
          paymentDueAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      }
    );

    const res = await passBid(token, auction._id);
    expect(res.status).toBe(200);

    const after = await Auction.findById(auction._id);
    expect(after.status).toBe(AUCTION_STATUS.PAYMENT_PENDING);
    expect(String(after.winnerId)).toBe(String(next.user._id));
    expect(after.salePricePaise).toBe(1100000); // the next bidder pays their own bid
    expect((await Bid.findById(winnerBid._id)).status).toBe(BID_STATUS.EXPIRED);
  });

  it("restores an expired auction's top bidder and reopens the window", async () => {
    const { token } = await createAdmin();
    const seller = await createAuctionUser();
    const bidder = await createUser();
    const auction = await createLiveAuction(seller.user._id, {
      status: AUCTION_STATUS.PAYMENT_EXPIRED,
      sellerType: 'PLATFORM',
    });
    const topBid = await Bid.create({
      auctionId: auction._id,
      bidderId: bidder.user._id,
      amountPaise: 1300000,
      status: BID_STATUS.EXPIRED,
    });
    await Auction.updateOne(
      { _id: auction._id },
      {
        $set: {
          winnerId: null,
          winningBidId: null,
          salePricePaise: null,
          currentBidId: topBid._id,
          currentBidderId: bidder.user._id,
          currentBidPaise: 1300000,
          passedBidderIds: [bidder.user._id],
        },
      }
    );

    const res = await passBid(token, auction._id);
    expect(res.status).toBe(200);

    const after = await Auction.findById(auction._id);
    expect(after.status).toBe(AUCTION_STATUS.PAYMENT_PENDING);
    expect(String(after.winnerId)).toBe(String(bidder.user._id));
    expect(after.paymentDueAt.getTime()).toBeGreaterThan(Date.now());
    expect((await Bid.findById(topBid._id)).status).toBe(BID_STATUS.WON);
  });

  it('409s when the auction cannot be passed on (e.g. LIVE)', async () => {
    const { token } = await createAdmin();
    const seller = await createAuctionUser();
    const auction = await createLiveAuction(seller.user._id, { sellerType: 'PLATFORM' });

    const res = await passBid(token, auction._id);
    expect(res.status).toBe(409);
  });
});
