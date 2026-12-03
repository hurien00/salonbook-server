import express from 'express';
import { ObjectId } from 'mongodb';
import {
  getSessionUser as resolveRequestUser,
  requireAdmin,
} from '../middleware/authMiddleware.js';
import { getCollections } from '../db/collections.js';
import { buildCustomerQuery, idVariants } from '../utils/appointmentHelpers.js';
import { isValidHttpUrl } from '../utils/upload.js';

const router = express.Router();

router.get('/user', requireAdmin, async (_req, res) => {
  const { usersCollection } = getCollections();
  try {
    const result = await usersCollection.find({}).toArray();
    res.json(result);
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch users' });
  }
});

// Admin: list & filter customers
router.get('/users', requireAdmin, async (req, res) => {
  const { usersCollection } = getCollections();
  try {
    const { search, status } = req.query;
    const query = { role: { $ne: 'admin' } };

    if (status === 'active') {
      query.isBlocked = { $ne: true };
    } else if (status === 'blocked') {
      query.isBlocked = true;
    }

    if (search && String(search).trim()) {
      const regex = new RegExp(String(search).trim(), 'i');
      query.$or = [{ name: regex }, { email: regex }, { phone: regex }];
    }

    const data = await usersCollection.find(query).sort({ createdAt: -1 }).toArray();
    return res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching filtered users:', error);
    return res.status(500).json({ success: false, message: 'Failed to load customers' });
  }
});

// Admin: single customer + appointments
router.get('/users/:id', requireAdmin, async (req, res) => {
  const { usersCollection, appointmentsCollection } = getCollections();
  try {
    const { id } = req.params;
    const filter = { _id: { $in: idVariants([id]) } };
    const userDoc = await usersCollection.findOne(filter);
    if (!userDoc) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const customerApps = await appointmentsCollection
      .find(buildCustomerQuery(userDoc))
      .sort({ createdAt: -1 })
      .toArray();

    return res.json({
      success: true,
      data: { user: userDoc, appointments: customerApps },
    });
  } catch (error) {
    console.error('Error fetching user details:', error);
    return res.status(500).json({ success: false, message: 'Failed to load user details' });
  }
});

// Admin: block / unblock customer
router.patch('/users/:id/block', requireAdmin, async (req, res) => {
  const { usersCollection } = getCollections();
  try {
    const { id } = req.params;
    const filter = { _id: { $in: idVariants([id]) } };
    const userDoc = await usersCollection.findOne(filter);
    if (!userDoc) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const nextBlocked = !Boolean(userDoc.isBlocked);
    await usersCollection.updateOne(filter, {
      $set: { isBlocked: nextBlocked, updatedAt: new Date() },
    });

    return res.json({
      success: true,
      message: `User ${nextBlocked ? 'blocked' : 'unblocked'} successfully`,
      data: { isBlocked: nextBlocked },
    });
  } catch (error) {
    console.error('Error toggling user block:', error);
    return res.status(500).json({ success: false, message: 'Failed to update user status' });
  }
});

// Update logged-in user/admin profile
router.put('/auth/profile', async (req, res) => {
  const { usersCollection } = getCollections();
  try {
    const currentUser = await resolveRequestUser(req);
    if (!currentUser) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { name, phone, image } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: 'Name cannot be empty' });
    }

    const updateFields = {
      name: String(name).trim(),
      phone: phone !== undefined ? String(phone).trim() : currentUser.phone || '',
      updatedAt: new Date(),
    };

    if (image !== undefined && String(image).trim()) {
      if (!isValidHttpUrl(image)) {
        return res.status(400).json({ success: false, message: 'Invalid image URL' });
      }
      updateFields.image = String(image).trim();
    }

    const filter =
      currentUser._id && ObjectId.isValid(String(currentUser._id))
        ? { _id: new ObjectId(String(currentUser._id)) }
        : { email: String(currentUser.email).toLowerCase() };

    const updatedDoc = await usersCollection.findOneAndUpdate(
      filter,
      { $set: updateFields },
      { returnDocument: 'after' },
    );

    const resultDoc = updatedDoc?.value || updatedDoc || { ...currentUser, ...updateFields };
    return res.json({
      success: true,
      message: 'Profile updated successfully',
      data: resultDoc,
    });
  } catch (error) {
    console.error('Error updating profile:', error);
    return res.status(500).json({ success: false, message: 'Failed to update profile' });
  }
});

export default router;
