const Service = require('../models/Service');

// @desc    Get all active services (with search, filter, sort)
// @route   GET /api/services
// @access  Public
const getServices = async (req, res, next) => {
  try {
    const { search, category, sort, limit } = req.query;

    const query = { status: 'active' };

    // Search by name (case-insensitive)
    if (search && search.trim() !== '') {
      query.serviceName = { $regex: search.trim(), $options: 'i' };
    }

    // Category filter
    if (category && category !== 'All' && category !== '') {
      query.category = category;
    }

    // Sorting
    let sortOption = { createdAt: -1 }; // default newest
    if (sort === 'price_asc') {
      sortOption = { price: 1 };
    } else if (sort === 'price_desc') {
      sortOption = { price: -1 };
    } else if (sort === 'duration_asc') {
      sortOption = { duration: 1 };
    }

    let servicesQuery = Service.find(query).sort(sortOption);

    if (limit) {
      servicesQuery = servicesQuery.limit(parseInt(limit, 10));
    }

    const services = await servicesQuery.exec();

    res.json({
      success: true,
      count: services.length,
      data: services,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get featured services (limit 6 active services for Home Page)
// @route   GET /api/services/featured
// @access  Public
const getFeaturedServices = async (req, res, next) => {
  try {
    const services = await Service.find({ status: 'active' })
      .sort({ createdAt: -1 })
      .limit(6);

    res.json({
      success: true,
      count: services.length,
      data: services,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single service by ID
// @route   GET /api/services/:id
// @access  Public (or Protected)
const getServiceById = async (req, res, next) => {
  try {
    const service = await Service.findById(req.params.id);

    if (!service) {
      return res.status(404).json({
        success: false,
        message: 'Service not found with the provided ID',
      });
    }

    res.json({
      success: true,
      data: service,
    });
  } catch (error) {
    next(error);
  }
};

// ==================== ADMIN CONTROLLERS ====================

// @desc    Get all services (Admin - both active and inactive)
// @route   GET /api/services/admin/all
// @access  Private/Admin
const getAllServicesAdmin = async (req, res, next) => {
  try {
    const { search, category, status } = req.query;
    const query = {};

    if (search && search.trim() !== '') {
      query.serviceName = { $regex: search.trim(), $options: 'i' };
    }
    if (category && category !== 'All') {
      query.category = category;
    }
    if (status && status !== 'All') {
      query.status = status;
    }

    const services = await Service.find(query).sort({ createdAt: -1 });

    res.json({
      success: true,
      count: services.length,
      data: services,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create a new service
// @route   POST /api/services
// @access  Private/Admin
const createService = async (req, res, next) => {
  try {
    const { serviceName, category, description, price, duration, image, status } = req.body;

    if (!serviceName || !category || !description || price === undefined || duration === undefined || !image) {
      return res.status(400).json({
        success: false,
        message: 'Please provide all required fields: serviceName, category, description, price, duration, image',
      });
    }

    const numPrice = Number(price);
    const numDuration = Number(duration);

    if (isNaN(numPrice) || numPrice <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Price must be a positive number',
      });
    }

    if (isNaN(numDuration) || numDuration <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Duration must be a positive number in minutes',
      });
    }

    const service = await Service.create({
      serviceName,
      category,
      description,
      price: numPrice,
      duration: numDuration,
      image,
      status: status || 'active',
    });

    res.status(201).json({
      success: true,
      message: 'Service created successfully',
      data: service,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update a service
// @route   PUT /api/services/:id
// @access  Private/Admin
const updateService = async (req, res, next) => {
  try {
    const { serviceName, category, description, price, duration, image, status } = req.body;

    const service = await Service.findById(req.params.id);
    if (!service) {
      return res.status(404).json({
        success: false,
        message: 'Service not found',
      });
    }

    if (price !== undefined) {
      const numPrice = Number(price);
      if (isNaN(numPrice) || numPrice <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Price must be a positive number',
        });
      }
      service.price = numPrice;
    }

    if (duration !== undefined) {
      const numDuration = Number(duration);
      if (isNaN(numDuration) || numDuration <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Duration must be a positive number in minutes',
        });
      }
      service.duration = numDuration;
    }

    if (serviceName) service.serviceName = serviceName;
    if (category) service.category = category;
    if (description) service.description = description;
    if (image) service.image = image;
    if (status) service.status = status;

    const updatedService = await service.save();

    res.json({
      success: true,
      message: 'Service updated successfully',
      data: updatedService,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete a service
// @route   DELETE /api/services/:id
// @access  Private/Admin
const deleteService = async (req, res, next) => {
  try {
    const service = await Service.findById(req.params.id);
    if (!service) {
      return res.status(404).json({
        success: false,
        message: 'Service not found',
      });
    }

    await Service.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: 'Service deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle service status (active <-> inactive)
// @route   PATCH /api/services/:id/status
// @access  Private/Admin
const toggleServiceStatus = async (req, res, next) => {
  try {
    const service = await Service.findById(req.params.id);
    if (!service) {
      return res.status(404).json({
        success: false,
        message: 'Service not found',
      });
    }

    service.status = service.status === 'active' ? 'inactive' : 'active';
    await service.save();

    res.json({
      success: true,
      message: `Service status updated to ${service.status}`,
      data: service,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getServices,
  getFeaturedServices,
  getServiceById,
  getAllServicesAdmin,
  createService,
  updateService,
  deleteService,
  toggleServiceStatus,
};
