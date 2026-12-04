import express from 'express';
import { ObjectId } from 'mongodb';
import { requireAdmin, protect } from '../middleware/authMiddleware.js';
import { getCollections } from '../db/collections.js';
import { isValidHttpUrl, removeLocalUploadIfExists } from '../utils/upload.js';

const router = express.Router();

// Get all services
async function listServices(req, res) {
  const { servicesCollection } = getCollections();
  try {
    const { search, category, sort, includeInactive } = req.query;
    const query = {};

    // Inactive services are only visible to admins.
    if (includeInactive === 'true') {
      if (String(req.user?.role || '').toLowerCase() !== 'admin') {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Only Admin can view inactive services',
        });
      }
    } else {
      query.status = 'active';
    }

    if (category && category !== 'All') query.category = String(category);
    if (search && String(search).trim()) {
      query.serviceName = { $regex: String(search).trim(), $options: 'i' };
    }

    let sortOption = { createdAt: -1 };
    if (sort === 'price_asc') sortOption = { price: 1 };
    if (sort === 'price_desc') sortOption = { price: -1 };

    const data = await servicesCollection.find(query).sort(sortOption).toArray();
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching services:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch services' });
  }
}

router.get('/services', listServices);

// Get single service by ID (signed-in users only; inactive services are admin-only)
router.get('/services/:id', protect, async (req, res) => {
  const { servicesCollection } = getCollections();
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid service ID' });
    }

    const service = await servicesCollection.findOne({ _id: new ObjectId(id) });
    if (!service) {
      return res.status(404).json({ success: false, message: 'Service not found' });
    }

    const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
    if (!isAdmin && String(service.status || 'active').toLowerCase() !== 'active') {
      return res.status(404).json({ success: false, message: 'Service not found' });
    }

    res.json({ success: true, data: service });
  } catch (error) {
    console.error('Error fetching service details:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch service' });
  }
});

// Create service (Admin only)
router.post('/services', requireAdmin, async (req, res) => {
  const { servicesCollection } = getCollections();
  try {
    const { serviceName, category, description, price, duration, status, image } = req.body;
    const numericPrice = Number(price);
    const numericDuration = Number(duration);

    if (!serviceName || !String(serviceName).trim()) {
      return res.status(400).json({ success: false, message: 'Service Name is required' });
    }
    if (!category || !String(category).trim()) {
      return res.status(400).json({ success: false, message: 'Service Category is required' });
    }
    if (!description || !String(description).trim()) {
      return res.status(400).json({ success: false, message: 'Description is required' });
    }
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      return res.status(400).json({ success: false, message: 'Price must be a positive number' });
    }
    if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
      return res.status(400).json({ success: false, message: 'Duration must be a positive number' });
    }

    if (!isValidHttpUrl(image)) {
      return res
        .status(400)
        .json({ success: false, message: 'Valid service image URL is required' });
    }

    const newService = {
      serviceName: String(serviceName).trim(),
      category: String(category).trim(),
      description: String(description).trim(),
      price: numericPrice,
      duration: numericDuration,
      image: String(image).trim(),
      status: status === 'inactive' ? 'inactive' : 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const insertResult = await servicesCollection.insertOne(newService);
    res.status(201).json({ success: true, data: { _id: insertResult.insertedId, ...newService } });
  } catch (error) {
    console.error('Error creating service:', error);
    res.status(500).json({ success: false, message: 'Failed to create service' });
  }
});

// Update service (Admin only)
router.patch('/services/:id', requireAdmin, async (req, res) => {
  const { servicesCollection } = getCollections();
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid service ID' });
    }

    const existingService = await servicesCollection.findOne({ _id: new ObjectId(id) });
    if (!existingService) {
      return res.status(404).json({ success: false, message: 'Service not found' });
    }

    const { serviceName, category, description, price, duration, status, image } = req.body;
    const updateFields = { updatedAt: new Date() };

    if (serviceName !== undefined) {
      if (!String(serviceName).trim()) {
        return res.status(400).json({ success: false, message: 'Service Name cannot be empty' });
      }
      updateFields.serviceName = String(serviceName).trim();
    }
    if (category !== undefined) {
      if (!String(category).trim()) {
        return res.status(400).json({ success: false, message: 'Service Category cannot be empty' });
      }
      updateFields.category = String(category).trim();
    }
    if (description !== undefined) {
      if (!String(description).trim()) {
        return res.status(400).json({ success: false, message: 'Description cannot be empty' });
      }
      updateFields.description = String(description).trim();
    }
    if (price !== undefined) {
      const numericPrice = Number(price);
      if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
        return res.status(400).json({ success: false, message: 'Price must be a positive number' });
      }
      updateFields.price = numericPrice;
    }
    if (duration !== undefined) {
      const numericDuration = Number(duration);
      if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
        return res
          .status(400)
          .json({ success: false, message: 'Duration must be a positive number' });
      }
      updateFields.duration = numericDuration;
    }
    if (status !== undefined) {
      updateFields.status = status === 'inactive' ? 'inactive' : 'active';
    }
    if (image !== undefined) {
      if (!isValidHttpUrl(image)) {
        return res.status(400).json({ success: false, message: 'Invalid service image URL' });
      }
      updateFields.image = String(image).trim();
      removeLocalUploadIfExists(existingService.image);
    }

    const updatedDoc = await servicesCollection.findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: updateFields },
      { returnDocument: 'after' },
    );

    res.json({ success: true, data: updatedDoc?.value || updatedDoc });
  } catch (error) {
    console.error('Error updating service:', error);
    res.status(500).json({ success: false, message: 'Failed to update service' });
  }
});

// Delete service (Admin only)
router.delete('/services/:id', requireAdmin, async (req, res) => {
  const { servicesCollection } = getCollections();
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid service ID' });
    }

    const existingService = await servicesCollection.findOne({ _id: new ObjectId(id) });
    if (!existingService) {
      return res.status(404).json({ success: false, message: 'Service not found' });
    }

    await servicesCollection.deleteOne({ _id: new ObjectId(id) });
    removeLocalUploadIfExists(existingService.image);
    res.json({ success: true, message: 'Service deleted successfully' });
  } catch (error) {
    console.error('Error deleting service:', error);
    res.status(500).json({ success: false, message: 'Failed to delete service' });
  }
});

export default router;
