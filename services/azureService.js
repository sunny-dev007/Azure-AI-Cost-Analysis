const { ClientSecretCredential } = require('@azure/identity');
const axios = require('axios');

class AzureService {
  constructor() {
    this.isInitialized = false;
    this.credential = null;
    
    // Load environment variables with better error handling
    this.subscriptionId = process.env.AZURE_SUBSCRIPTION_ID;
    this.tenantId = process.env.AZURE_TENANT_ID;
    this.clientId = process.env.AZURE_CLIENT_ID;
    this.clientSecret = process.env.AZURE_CLIENT_SECRET;
    
    // Log credential status for debugging
    console.log('🔑 Azure Service Constructor - Credential Status:');
    console.log(`  - Subscription ID: ${this.subscriptionId ? '✅ Set' : '❌ Missing'}`);
    console.log(`  - Tenant ID: ${this.tenantId ? '✅ Set' : '❌ Missing'}`);
    console.log(`  - Client ID: ${this.clientId ? '✅ Set' : '❌ Missing'}`);
    console.log(`  - Client Secret: ${this.clientSecret ? '✅ Set' : '❌ Missing'}`);
    
    // Enhanced request throttling and caching
    this.requestQueue = [];
    this.isProcessing = false;
    this.lastRequestTime = 0;
    this.minRequestInterval = 200; // Minimum 200ms between requests
    
    // Rate limiting configuration
    this.rateLimit = {
      maxRetries: 10, // Increased from 3 for 429 errors
      baseDelay: 1000, // 1 second base
      maxDelay: 60000, // 60 seconds max
      jitterFactor: 0.3 // 30% random jitter
    };
    
    // Cache for expensive API calls
    this.cache = new Map();
    this.cacheExpiry = {
      costs: 5 * 60 * 1000, // 5 minutes for cost data
      metrics: 10 * 60 * 1000, // 10 minutes for metrics
      resources: 15 * 60 * 1000 // 15 minutes for resource lists
    };
  }

  async initialize() {
    try {
      console.log('🚀 Initializing Azure Service...');
      console.log('🔍 Checking Azure credentials...');
      
      if (!this.subscriptionId || !this.tenantId || !this.clientId || !this.clientSecret) {
        console.log('⚠️ Azure credentials not configured, using mock data mode');
        console.log('📋 Missing credentials:');
        if (!this.subscriptionId) console.log('  - AZURE_SUBSCRIPTION_ID');
        if (!this.tenantId) console.log('  - AZURE_TENANT_ID');
        if (!this.clientId) console.log('  - AZURE_CLIENT_ID');
        if (!this.clientSecret) console.log('  - AZURE_CLIENT_SECRET');
        console.log('💡 Please check your .env file and ensure all Azure credentials are set');
        
        this.isInitialized = false;
        return false;
      }

      console.log('✅ All Azure credentials are present, attempting authentication...');
      
      try {
        this.credential = new ClientSecretCredential(
          this.tenantId,
          this.clientId,
          this.clientSecret
        );

        // Test the connection
        console.log('🔐 Testing Azure authentication...');
        const token = await this.getAccessToken();
        console.log('✅ Azure authentication successful');
        
        this.isInitialized = true;
        console.log('✅ Azure service initialized successfully');
        return true;
      } catch (authError) {
        console.error('❌ Azure authentication failed:', authError.message);
        console.error('🔍 Authentication error details:', {
          tenantId: this.tenantId,
          clientId: this.clientId,
          hasClientSecret: !!this.clientSecret,
          error: authError.message
        });
        
        this.isInitialized = false;
        return false;
      }
    } catch (error) {
      console.error('❌ Failed to initialize Azure service:', error.message);
      console.error('🔍 Initialization error details:', error);
      this.isInitialized = false;
      return false;
    }
  }

  // Cache management
  getCachedData(key) {
    const cached = this.cache.get(key);
    if (!cached) return null;
    
    if (Date.now() > cached.expiry) {
      this.cache.delete(key);
      return null;
    }
    
    return cached.data;
  }
  
  setCachedData(key, data, ttl) {
    this.cache.set(key, {
      data,
      expiry: Date.now() + ttl
    });
  }
  
  // Exponential backoff with jitter
  calculateBackoff(attempt, baseDelay = 1000, maxDelay = 60000, jitterFactor = 0.3) {
    // Exponential: 1s, 2s, 4s, 8s, 16s, 32s, 60s (capped)
    const exponentialDelay = Math.min(baseDelay * Math.pow(2, attempt - 1), maxDelay);
    
    // Add random jitter (±30% by default)
    const jitter = exponentialDelay * jitterFactor * (Math.random() * 2 - 1);
    
    return Math.floor(exponentialDelay + jitter);
  }
  
  // Throttled request method to prevent rate limiting
  async throttledRequest(requestFn) {
    return new Promise((resolve, reject) => {
      const now = Date.now();
      const timeSinceLastRequest = now - this.lastRequestTime;
      
      if (timeSinceLastRequest < this.minRequestInterval) {
        const delay = this.minRequestInterval - timeSinceLastRequest;
        setTimeout(() => {
          this.executeRequest(requestFn, resolve, reject);
        }, delay);
      } else {
        this.executeRequest(requestFn, resolve, reject);
      }
    });
  }

  async executeRequest(requestFn, resolve, reject) {
    try {
      this.lastRequestTime = Date.now();
      const result = await requestFn();
      resolve(result);
    } catch (error) {
      reject(error);
    }
  }

  async getAccessToken() {
    if (!this.credential) {
      throw new Error('Azure credentials not initialized');
    }
    
    const token = await this.credential.getToken('https://management.azure.com/.default');
    if (!token || !token.token) {
      throw new Error('Failed to get valid access token');
    }
    return token.token;
  }

  /**
   * Validate service principal permissions
   * Checks if the service principal has the required roles assigned
   */
  async validatePermissions() {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        return {
          valid: false,
          error: 'Azure service not initialized',
          requiredRoles: this.getRequiredRoles(),
          fixCommands: this.getFixCommands()
        };
      }

      const requiredRoles = this.getRequiredRoles();
      const validationResults = [];
      let allValid = true;

      // Test each required permission
      for (const role of requiredRoles) {
        try {
          // Test subscription read permission
          if (role === 'Reader') {
            try {
              await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}`);
              validationResults.push({
                role: 'Reader',
                status: 'valid',
                message: 'Has subscription read access'
              });
            } catch (error) {
              if (error.status === 403) {
                allValid = false;
                validationResults.push({
                  role: 'Reader',
                  status: 'missing',
                  message: error.message,
                  fixCommand: error.fixCommand
                });
              } else {
                validationResults.push({
                  role: 'Reader',
                  status: 'unknown',
                  message: `Error testing: ${error.message}`
                });
              }
            }
          }

          // Test cost management permission
          if (role === 'Cost Management Reader') {
            try {
              const query = {
                type: 'Usage',
                timeframe: 'TheLastMonth',
                dataset: {
                  granularity: 'None',
                  aggregation: {
                    totalCost: {
                      name: 'PreTaxCost',
                      function: 'Sum'
                    }
                  }
                }
              };
              await this.makeAzureRequest(
                `/subscriptions/${this.subscriptionId}/providers/Microsoft.CostManagement/query`,
                { 'api-version': '2021-10-01' },
                'POST',
                query
              );
              validationResults.push({
                role: 'Cost Management Reader',
                status: 'valid',
                message: 'Has cost management read access'
              });
            } catch (error) {
              if (error.status === 403) {
                allValid = false;
                validationResults.push({
                  role: 'Cost Management Reader',
                  status: 'missing',
                  message: error.message,
                  fixCommand: error.fixCommand
                });
              } else {
                validationResults.push({
                  role: 'Cost Management Reader',
                  status: 'unknown',
                  message: `Error testing: ${error.message}`
                });
              }
            }
          }
        } catch (error) {
          allValid = false;
          validationResults.push({
            role: role,
            status: 'error',
            message: error.message
          });
        }
      }

      return {
        valid: allValid,
        clientId: this.clientId,
        subscriptionId: this.subscriptionId,
        tenantId: this.tenantId,
        requiredRoles: requiredRoles,
        validationResults: validationResults,
        fixCommands: this.getFixCommands()
      };
    } catch (error) {
      return {
        valid: false,
        error: error.message,
        requiredRoles: this.getRequiredRoles(),
        fixCommands: this.getFixCommands()
      };
    }
  }

  /**
   * Get list of required Azure RBAC roles
   */
  getRequiredRoles() {
    return [
      'Reader',
      'Cost Management Reader'
    ];
  }

  /**
   * Get fix commands for missing permissions
   */
  getFixCommands() {
    const commands = [];
    
    commands.push({
      role: 'Reader',
      command: `az role assignment create --assignee "${this.clientId}" --role "Reader" --scope "/subscriptions/${this.subscriptionId}"`,
      description: 'Grants read access to subscription resources'
    });

    commands.push({
      role: 'Cost Management Reader',
      command: `az role assignment create --assignee "${this.clientId}" --role "Cost Management Reader" --scope "/subscriptions/${this.subscriptionId}"`,
      description: 'Grants read access to cost management data'
    });

    return commands;
  }

  async makeAzureRequest(endpoint, params = {}, method = 'GET', data = null, options = {}) {
    // Check cache for GET requests (especially Cost Management API)
    const isCostManagement = endpoint.includes('CostManagement');
    const cacheKey = `${method}:${endpoint}:${JSON.stringify(params)}`;
    
    if (method === 'GET' && options.cacheable !== false) {
      const cached = this.getCachedData(cacheKey);
      if (cached) {
        console.log(`📦 Using cached data for: ${endpoint}`);
        return cached;
      }
    }
    
    return this.throttledRequest(async () => {
      // Use enhanced retry config for rate-limited endpoints
      const maxRetries = isCostManagement ? this.rateLimit.maxRetries : 5;
      const baseDelay = this.rateLimit.baseDelay;
      
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          const token = await this.getAccessToken();
          
          // Build URL - preserve api-version for retries by not mutating params
          let url = `https://management.azure.com${endpoint}`;
          let requestParams = { ...params }; // Clone params to avoid mutation
          
          if (method === 'POST' && requestParams['api-version']) {
            url += `?api-version=${requestParams['api-version']}`;
            const { 'api-version': _, ...otherParams } = requestParams;
            requestParams = otherParams;
          }
          
          console.log(`🌐 Making Azure request to: ${url} (attempt ${attempt}/${maxRetries})`);

          const config = {
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json'
            },
            params: method === 'GET' ? {
              'api-version': '2021-04-01', // Default API version for most ARM calls
              ...requestParams
            } : requestParams,
            timeout: 30000 // 30 second timeout
          };

          let response;
          if (method === 'GET') {
            response = await axios.get(url, config);
          } else if (method === 'POST') {
            response = await axios.post(url, data, config);
          } else if (method === 'PUT') {
            response = await axios.put(url, data, config);
          } else if (method === 'DELETE') {
            response = await axios.delete(url, config);
          } else {
            throw new Error(`Unsupported HTTP method: ${method}`);
          }

          console.log(`✅ Azure request successful: ${endpoint}`);
          
          // Cache successful GET responses
          if (method === 'GET' && options.cacheable !== false) {
            const ttl = isCostManagement ? this.cacheExpiry.costs : this.cacheExpiry.resources;
            this.setCachedData(cacheKey, response.data, ttl);
          }
          
          return response.data;
          
        } catch (error) {
          const isLastAttempt = attempt === maxRetries;
          console.error(`❌ Azure request failed (attempt ${attempt}/${maxRetries}):`, error.message);
          
          // Handle rate limiting with enhanced retry logic
          if (error.response?.status === 429) {
            if (!isLastAttempt) {
              // Use exponential backoff with jitter
              const retryAfterHeader = parseInt(error.response.headers['retry-after']) || 0;
              const backoffDelay = this.calculateBackoff(
                attempt,
                baseDelay,
                this.rateLimit.maxDelay,
                this.rateLimit.jitterFactor
              );
              
              // Use the larger of retry-after header or calculated backoff
              const delay = Math.max(retryAfterHeader * 1000, backoffDelay);
              
              console.log(`⏳ Rate limited (429). Using exponential backoff: ${delay}ms (attempt ${attempt}/${maxRetries})`);
              await new Promise(resolve => setTimeout(resolve, delay));
              continue;
            } else {
              // Last attempt - log warning but don't throw, return graceful error
              console.warn(`⚠️ Rate limit exceeded after ${maxRetries} retries for ${endpoint}`);
              console.warn(`💡 This is non-fatal - will use cached/partial data if available`);
              
              // Return a graceful error object instead of throwing
              return {
                error: 'RateLimitExceeded',
                message: 'Azure API rate limit exceeded. Using cached or partial data.',
                endpoint,
                retriesAttempted: maxRetries,
                suggestion: 'Please try again in a few minutes or reduce the frequency of requests.'
              };
            }
          }
          
          // Handle authorization failures (403) - don't retry, provide clear guidance
          if (error.response?.status === 403) {
            const errorData = error.response.data?.error || {};
            const errorCode = errorData.code || 'AuthorizationFailed';
            const errorMessage = errorData.message || error.message;
            
            // Extract required action from error message
            const actionMatch = errorMessage.match(/action '([^']+)'/);
            const requiredAction = actionMatch ? actionMatch[1] : 'unknown';
            
            // Map actions to required roles
            const actionToRoleMap = {
              'Microsoft.Resources/subscriptions/read': 'Reader',
              'Microsoft.CostManagement/Query/read': 'Cost Management Reader',
              'Microsoft.Resources/subscriptions/resourceGroups/read': 'Reader',
              'Microsoft.Resources/subscriptions/resources/read': 'Reader',
              'Microsoft.Advisor/recommendations/read': 'Reader'
            };
            
            const requiredRole = actionToRoleMap[requiredAction] || 'Reader';
            
            console.error(`\n🔒 AUTHORIZATION FAILED (403)`);
            console.error(`   Error Code: ${errorCode}`);
            console.error(`   Error Message: ${errorMessage}`);
            console.error(`   Required Action: ${requiredAction}`);
            console.error(`   Required Role: ${requiredRole}`);
            console.error(`   Client ID: ${this.clientId}`);
            console.error(`   Subscription ID: ${this.subscriptionId}`);
            console.error(`\n💡 SOLUTION:`);
            console.error(`   The service principal does not have the required permissions.`);
            console.error(`   Run the following command to fix this:`);
            console.error(`   az role assignment create \\`);
            console.error(`     --assignee "${this.clientId}" \\`);
            console.error(`     --role "${requiredRole}" \\`);
            console.error(`     --scope "/subscriptions/${this.subscriptionId}"`);
            console.error(`\n   Or run the fix script: ./fix-azure-permissions.sh\n`);
            
            // Create enhanced error with guidance
            const enhancedError = new Error(`Authorization Failed: ${errorMessage}`);
            enhancedError.status = 403;
            enhancedError.code = errorCode;
            enhancedError.requiredAction = requiredAction;
            enhancedError.requiredRole = requiredRole;
            enhancedError.clientId = this.clientId;
            enhancedError.subscriptionId = this.subscriptionId;
            enhancedError.fixCommand = `az role assignment create --assignee "${this.clientId}" --role "${requiredRole}" --scope "/subscriptions/${this.subscriptionId}"`;
            
            throw enhancedError;
          }
          
          // Handle other errors
          if (error.response) {
            console.error(`Status: ${error.response.status}`);
            console.error(`Error: ${JSON.stringify(error.response.data, null, 2)}`);
          }
          
          // If this is the last attempt, throw the error
          if (attempt === maxRetries) {
            throw error;
          }
          
          // For other errors, wait before retry
          const delay = baseDelay * Math.pow(2, attempt - 1); // Exponential backoff
          console.log(`⏳ Waiting ${delay}ms before retry...`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    });
  }

  async getSubscriptionSummary() {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        console.log('⚠️ Azure not initialized, returning mock data');
        return this.getMockSubscriptionSummary();
      }

      console.log('🔍 Fetching real Azure subscription data...');

      try {
        // Get subscription info
        const subscription = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}`);
        console.log('✅ Subscription data fetched:', subscription.displayName);
        
        // Get resource groups
        const resourceGroups = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}/resourcegroups`);
        console.log('✅ Resource groups fetched:', resourceGroups.value?.length || 0);
        
        // Get resources count
        const resources = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}/resources`);
        console.log('✅ Resources fetched:', resources.value?.length || 0);
        
        // Get locations
        const locations = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}/locations`);

        const summary = {
          subscriptionId: this.subscriptionId,
          subscriptionName: subscription.displayName,
          tenantId: this.tenantId,
          totalResources: resources.value?.length || 0,
          resourceGroups: resourceGroups.value?.length || 0,
          resourceTypes: this.processResourceTypes(resources.value || []),
          costTrend: 'stable', // This would come from cost analysis
          lastUpdated: new Date().toISOString()
        };

        console.log('📊 Real Azure summary generated:', {
          resources: summary.totalResources,
          resourceGroups: summary.resourceGroups,
          resourceTypes: Object.keys(summary.resourceTypes).length
        });

        return summary;
      } catch (apiError) {
        console.error('❌ Azure API call failed:', apiError.message);
        console.error('❌ API Error details:', JSON.stringify(apiError.response?.data || apiError, null, 2));
        
        // If it's an authorization error, don't fall back to mock data - throw it so the API can return proper error
        if (apiError.status === 403 || apiError.code === 'AuthorizationFailed') {
          throw apiError;
        }
        
        // Fall back to mock data when Azure API fails for other reasons
        console.log('⚠️ Falling back to mock data due to Azure API failure');
        return this.getMockSubscriptionSummary();
      }
    } catch (error) {
      console.error('❌ Failed to get subscription summary:', error.message);
      
      // If it's an authorization error, don't fall back to mock data - throw it
      if (error.status === 403 || error.code === 'AuthorizationFailed') {
        throw error;
      }
      
      // Fall back to mock data for other errors
      return this.getMockSubscriptionSummary();
    }
  }

  async getResources(filters = {}) {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        console.log('⚠️ Azure not initialized, returning mock resources');
        return this.getMockResources(filters);
      }

      console.log('🔍 Fetching real Azure resources...');

      try {
        const resources = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}/resources`);
        
        // Also get cost data to map to resources
        let costData = null;
        try {
          const costs = await this.getCosts();
          costData = costs.costs || [];
        } catch (costError) {
          console.log('⚠️ Could not fetch cost data for resources:', costError.message);
        }

        const processedResources = (resources.value || []).map(resource => {
          const resourceGroup = resource.id.split('/')[4]; // Extract resource group from ID
          
          // Find cost for this resource type and resource group
          let cost = 0;
          if (costData) {
            const costItem = costData.find(c => 
              c.resourceType === resource.type && 
              c.resourceGroup === resourceGroup
            );
            if (costItem) {
              cost = costItem.cost;
            }
          }

          return {
            id: resource.id,
            name: resource.name,
            type: resource.type,
            location: resource.location,
            resourceGroup: resourceGroup,
            tags: resource.tags || {},
            properties: resource.properties || {},
            status: 'Active',
            cost: cost,
            currency: 'USD'
          };
        });

        console.log(`✅ Real Azure resources fetched: ${processedResources.length}`);
        return processedResources;
      } catch (apiError) {
        console.error('❌ Azure API call failed:', apiError.message);
        console.error('❌ API Error details:', JSON.stringify(apiError.response?.data || apiError, null, 2));
        
        // If it's an authorization error, don't fall back to mock data - throw it so the API can return proper error
        if (apiError.status === 403 || apiError.code === 'AuthorizationFailed') {
          throw apiError;
        }
        
        // Fall back to mock data when Azure API fails for other reasons
        console.log('⚠️ Falling back to mock data due to Azure API failure');
        return this.getMockResources(filters);
      }
    } catch (error) {
      console.error('❌ Failed to get resources:', error.message);
      
      // If it's an authorization error, don't fall back to mock data - throw it
      if (error.status === 403 || error.code === 'AuthorizationFailed') {
        throw error;
      }
      
      // Fall back to mock data for other errors
      return this.getMockResources(filters);
    }
  }

  async getResourceGroups() {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        console.log('⚠️ Azure not initialized, returning mock resource groups');
        return this.getMockResourceGroups();
      }

      console.log('🔍 Fetching real Azure resource groups...');

      try {
        const resourceGroups = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}/resourcegroups`);
        
        // Also get cost data to map to resource groups
        let costData = null;
        try {
          const costs = await this.getCosts();
          costData = costs.costs || [];
        } catch (costError) {
          console.log('⚠️ Could not fetch cost data for resource groups:', costError.message);
        }

        const processedGroups = (resourceGroups.value || []).map(rg => {
          // Find total cost for this resource group
          let totalCost = 0;
          if (costData) {
            const groupCosts = costData.filter(c => c.resourceGroup === rg.name);
            totalCost = groupCosts.reduce((sum, cost) => sum + cost.cost, 0);
          }

          return {
            id: rg.id,
            name: rg.name,
            location: rg.location,
            tags: rg.tags || {},
            properties: rg.properties || {},
            totalCost: totalCost,
            currency: 'USD'
          };
        });

        console.log(`✅ Real Azure resource groups fetched: ${processedGroups.length}`);
        return processedGroups;
      } catch (apiError) {
        console.error('❌ Azure API call failed:', apiError.message);
        console.error('❌ API Error details:', JSON.stringify(apiError.response?.data || apiError, null, 2));
        
        // If it's an authorization error, don't fall back to mock data - throw it so the API can return proper error
        if (apiError.status === 403 || apiError.code === 'AuthorizationFailed') {
          throw apiError;
        }
        
        // Fall back to mock data when Azure API fails for other reasons
        console.log('⚠️ Falling back to mock data due to Azure API failure');
        return this.getMockResourceGroups();
      }
    } catch (error) {
      console.error('❌ Failed to get resource groups:', error.message);
      
      // If it's an authorization error, don't fall back to mock data - throw it
      if (error.status === 403 || error.code === 'AuthorizationFailed') {
        throw error;
      }
      
      // Fall back to mock data for other errors
      return this.getMockResourceGroups();
    }
  }

  async getCosts(timeframe = 'Last30Days') {
    try {
      if (!this.isInitialized) {
        console.log('⚠️ Azure service not initialized, using mock cost data');
        return this.getMockCosts(timeframe);
      }

      const query = {
        type: 'Usage',
        timeframe: timeframe,
        dataset: {
          granularity: 'Daily',
          aggregation: {
            totalCost: {
              name: 'PreTaxCost',
              function: 'Sum'
            }
          },
          grouping: [
            {
              type: 'Dimension',
              name: 'ResourceType'
            }
          ]
        }
      };

      try {
        const costResponse = await this.makeAzureRequest(
          `/subscriptions/${this.subscriptionId}/providers/Microsoft.CostManagement/query`,
          { 'api-version': '2021-10-01' },
          'POST',
          query
        );

        if (costResponse && costResponse.rows && costResponse.rows.length > 0) {
          const costs = costResponse.rows.map(row => ({
            resourceType: row[1] || 'Unknown',
            cost: parseFloat(row[0]) || 0,
            date: row[2] || new Date().toISOString().split('T')[0]
          }));

          const totalCost = costs.reduce((sum, item) => sum + item.cost, 0);

          return {
            totalCost: totalCost,
            currency: costResponse.currency || 'USD',
            timeframe: timeframe,
            costs: costs
          };
        } else {
          console.log('⚠️ Cost Management API returned no data, using mock data');
          return this.getMockCosts(timeframe);
        }
      } catch (apiError) {
        console.error('❌ Cost Management API failed:', apiError.message);
        
        // If it's an authorization error, don't fall back to mock data - throw it so the API can return proper error
        if (apiError.status === 403 || apiError.code === 'AuthorizationFailed') {
          throw apiError;
        }
        
        // Fall back to mock data when Azure API fails for other reasons
        console.log('⚠️ Falling back to mock cost data');
        return this.getMockCosts(timeframe);
      }
    } catch (error) {
      console.error('❌ Failed to get costs:', error.message);
      
      // If it's an authorization error, don't fall back to mock data - throw it
      if (error.status === 403 || error.code === 'AuthorizationFailed') {
        throw error;
      }
      
      // Fall back to mock data for other errors
      return this.getMockCosts(timeframe);
    }
  }

  async getRecommendations() {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        console.log('⚠️ Azure not initialized, returning mock recommendations');
        return this.getMockRecommendations();
      }

      console.log('🔍 Fetching real Azure recommendations...');

      // For now, return mock recommendations since Advisor API requires more complex setup
      console.log('⚠️ Advisor API not implemented yet, using mock data');
      return this.getMockRecommendations();
    } catch (error) {
      console.error('❌ Failed to get recommendations:', error.message);
      return this.getMockRecommendations();
    }
  }

  async getLocations() {
    try {
      if (!this.isInitialized) {
        console.log('⚠️ Azure service not initialized, using mock locations');
        return this.getMockLocations();
      }

      try {
        const locations = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}/locations`);
        
        if (locations && locations.value && locations.value.length > 0) {
          const processedLocations = locations.value.map(location => ({
            name: location.name,
            displayName: location.displayName,
            latitude: location.latitude,
            longitude: location.longitude
          }));

          console.log(`✅ Real Azure locations fetched: ${processedLocations.length}`);
          return processedLocations;
        } else {
          console.log('⚠️ Azure locations API returned no data, using mock data');
          return this.getMockLocations();
        }
      } catch (apiError) {
        console.error('❌ Azure API call failed for locations:', apiError.message);
        console.log('⚠️ Falling back to mock locations data');
        return this.getMockLocations();
      }
    } catch (error) {
      console.error('❌ Failed to get locations:', error.message);
      return this.getMockLocations();
    }
  }

  async getResourceTypes() {
    try {
      if (!this.isInitialized) {
        console.log('⚠️ Azure service not initialized, using mock resource types');
        return this.getMockResourceTypes();
      }

      try {
        const resources = await this.makeAzureRequest(`/subscriptions/${this.subscriptionId}/resources`);
        
        if (resources && resources.value && resources.value.length > 0) {
          const resourceTypes = [...new Set(resources.value.map(r => r.type))];
          
          console.log(`✅ Real Azure resource types fetched: ${resourceTypes.length}`);
          return resourceTypes;
        } else {
          console.log('⚠️ Azure resources API returned no data, using mock data');
          return this.getMockResourceTypes();
        }
      } catch (apiError) {
        console.error('❌ Azure API call failed for resource types:', apiError.message);
        console.log('⚠️ Falling back to mock resource types data');
        return this.getMockResourceTypes();
      }
    } catch (error) {
      console.error('❌ Failed to get resource types:', error.message);
      return this.getMockResourceTypes();
    }
  }

  async getCostTrends(days = 30) {
    try {
      if (!this.isInitialized) {
        console.log('⚠️ Azure service not initialized, using mock cost trends');
        return this.getMockCostTrends(days);
      }

      const query = {
        type: 'Usage',
        timeframe: 'Custom',
        timePeriod: {
          from: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
          to: new Date().toISOString().split('T')[0]
        },
        dataset: {
          granularity: 'Daily',
          aggregation: {
            totalCost: {
              name: 'PreTaxCost',
              function: 'Sum'
            }
          }
        }
      };

      try {
        const trendResponse = await this.makeAzureRequest(
          `/subscriptions/${this.subscriptionId}/providers/Microsoft.CostManagement/query`,
          { 'api-version': '2021-10-01' },
          'POST',
          query
        );

        if (trendResponse && trendResponse.rows && trendResponse.rows.length > 0) {
          const trends = trendResponse.rows.map(row => ({
            date: row[1] || new Date().toISOString().split('T')[0],
            cost: parseFloat(row[0]) || 0
          }));

          return {
            timeframe: `${days} days`,
            currency: trendResponse.currency || 'USD',
            trends: trends,
            totalCost: trends.reduce((sum, item) => sum + item.cost, 0)
          };
        } else {
          console.log('⚠️ Cost Management API returned no trend data, using mock data');
          return this.getMockCostTrends(days);
        }
      } catch (apiError) {
        console.error('❌ Cost Management API failed for trends:', apiError.message);
        
        // If it's an authorization error, don't fall back to mock data - throw it so the API can return proper error
        if (apiError.status === 403 || apiError.code === 'AuthorizationFailed') {
          throw apiError;
        }
        
        // Fall back to mock data when Azure API fails for other reasons
        console.log('⚠️ Falling back to mock cost trends');
        return this.getMockCostTrends(days);
      }
    } catch (error) {
      console.error('❌ Failed to get cost trends:', error.message);
      
      // If it's an authorization error, don't fall back to mock data - throw it
      if (error.status === 403 || error.code === 'AuthorizationFailed') {
        throw error;
      }
      
      // Fall back to mock data for other errors
      return this.getMockCostTrends(days);
    }
  }

  /**
   * Get current actual costs for a specific resource group using Azure CLI
   * This provides more accurate cost data than the Cost Management API
   */
  async getResourceGroupCosts(resourceGroupName, days = 30) {
    // Auto-initialize if not already initialized
    if (!this.isInitialized) {
      console.log('⚠️ Azure service not initialized, attempting to initialize...');
      await this.initialize();
    }

    if (!this.isInitialized) {
      console.log('❌ Failed to initialize Azure service, cannot get resource group costs');
      throw new Error('Azure service not initialized');
    }

    const fromDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const toDate = new Date().toISOString().split('T')[0];
    
    console.log(`💰 Fetching actual costs for resource group: ${resourceGroupName}`);
    console.log(`📅 Date range: ${fromDate} to ${toDate} (${days} days)`);

    // Use Cost Management API directly with resource group filter
    // Note: Azure CLI 'az consumption usage list' does NOT include resource group info
    try {
        console.log('💎 Using Azure Cost Management API with resource group filter...');
        
      const query = {
        type: 'ActualCost',
        timeframe: 'Custom',
        timePeriod: {
          from: fromDate,
          to: toDate
        },
        dataset: {
          granularity: 'None', // Use 'None' to get total accumulated cost, not daily breakdown
          aggregation: {
            totalCost: {
              name: 'Cost',
              function: 'Sum'
            },
            totalCostUSD: {
              name: 'CostUSD',
              function: 'Sum'
            }
          },
          grouping: [
            {
              type: 'Dimension',
              name: 'ResourceId'
            },
            {
              type: 'Dimension',
              name: 'ResourceType'
            }
          ],
          filter: {
            dimensions: {
              name: 'ResourceGroupName',
              operator: 'In',
              values: [resourceGroupName]
            }
          }
        }
      };

        let costResponse; // Declare outside try so it's accessible in catch
        costResponse = await this.makeAzureRequest(
          `/subscriptions/${this.subscriptionId}/providers/Microsoft.CostManagement/query`,
          { 'api-version': '2023-03-01' },
          'POST',
          query
        );

        console.log('✅ Got cost data from Cost Management API');
        console.log(`📊 Total rows returned: ${costResponse.properties?.rows?.length || 0}`);

        // Check if response indicates rate limiting
        if (costResponse && costResponse.error === 'RateLimitExceeded') {
          throw new Error('RateLimitExceeded'); // Will be caught and handled gracefully
        }

        if (costResponse && costResponse.properties && costResponse.properties.rows) {
          const rows = costResponse.properties.rows;
          const columns = costResponse.properties.columns;
          
          // Log column names for debugging
          console.log(`📋 Columns: ${columns.map(c => c.name).join(', ')}`);
          
          // Prefer CostUSD if available, otherwise use Cost
          const costUSDIndex = columns.findIndex(col => col.name === 'CostUSD');
          const costIndex = columns.findIndex(col => col.name === 'Cost');
          const useCostIndex = costUSDIndex >= 0 ? costUSDIndex : costIndex;
          
          const resourceIdIndex = columns.findIndex(col => col.name === 'ResourceId');
          const resourceTypeIndex = columns.findIndex(col => col.name === 'ResourceType');

          console.log(`💡 Using cost column: ${columns[useCostIndex]?.name || 'Cost'}`);

          let totalCost = 0;
          const resourceCosts = {};

          rows.forEach((row, index) => {
            const cost = parseFloat(row[useCostIndex]) || 0;
            const resourceId = row[resourceIdIndex] || 'Unknown';
            const resourceType = row[resourceTypeIndex] || 'Unknown';
            
            // Extract resource name - handle nested resources (e.g., databases)
            // For nested: /subscriptions/.../resourceGroups/RG/providers/Microsoft.Sql/servers/server/databases/db
            // We want both the full path and the last segment for matching
            const resourceIdParts = resourceId.split('/');
            const resourceName = resourceIdParts[resourceIdParts.length - 1] || resourceId;
            const parentResource = resourceIdParts[resourceIdParts.length - 3] || null; // e.g., server name for databases

            if (index === 0) {
              console.log(`📝 Sample row: ResourceId=${resourceId}, ResourceName=${resourceName}, Cost=${cost}, Type=${resourceType}`);
            }

            totalCost += cost;

            // Use full resource ID as key for better matching, but also store name
            const costKey = resourceId.toLowerCase(); // Use full ID for uniqueness
            
            if (!resourceCosts[costKey]) {
              resourceCosts[costKey] = {
                resourceId: resourceId,
                resourceName: resourceName,
                resourceType: resourceType,
                parentResource: parentResource,
                totalCost: 0,
                costByCategory: {}
              };
            }

            resourceCosts[costKey].totalCost += cost;
          });

          // Currency from API (should be USD)
          const currency = costResponse.properties.currency || 'USD';
          
          console.log(`💰 Total cost calculated: ${totalCost.toFixed(2)} ${currency}`);
          console.log(`📦 Number of resources with costs: ${Object.keys(resourceCosts).length}`);

          // Convert to array and sort by cost (highest first)
          const breakdownArray = Object.values(resourceCosts)
            .sort((a, b) => b.totalCost - a.totalCost)
            .map(item => ({
              resourceId: item.resourceId,
              resourceName: item.resourceName,
              resourceType: item.resourceType,
              parentResource: item.parentResource,
              totalCost: item.totalCost,
              costByCategory: item.costByCategory
            }));

          return {
            resourceGroupName: resourceGroupName,
            totalCost: totalCost,
            currency: currency,
            period: `Last ${days} days`,
            fromDate: fromDate,
            toDate: toDate,
            breakdown: breakdownArray,
            method: 'Cost Management API'
          };
        } else {
          console.log('⚠️ Cost Management API returned no data');
          return {
            resourceGroupName: resourceGroupName,
            totalCost: 0,
            currency: 'USD',
            period: `Last ${days} days`,
            fromDate: fromDate,
            toDate: toDate,
            breakdown: [],
            note: 'No cost data available for this resource group in the selected period',
            method: 'Cost Management API'
          };
        }
    } catch (error) {
      console.error('❌ Failed to get resource group costs:', error.message);
      
      // Check if this is a rate limit error from our graceful handling
      if (costResponse && costResponse.error === 'RateLimitExceeded') {
        console.warn('⚠️ Rate limit encountered - attempting to use cached cost data');
        
        // Try to find cached cost data
        const cacheKey = `POST:/subscriptions/${this.subscriptionId}/providers/Microsoft.CostManagement/query:${JSON.stringify({ 'api-version': '2023-03-01' })}`;
        const cachedData = this.getCachedData(cacheKey);
        
        if (cachedData && cachedData.properties) {
          console.log('✅ Using cached cost data from previous successful request');
          // Process cached data same way as fresh data
          const rows = cachedData.properties.rows;
          const columns = cachedData.properties.columns;
          
          const costUSDIndex = columns.findIndex(col => col.name === 'CostUSD');
          const costIndex = columns.findIndex(col => col.name === 'Cost');
          const useCostIndex = costUSDIndex >= 0 ? costUSDIndex : costIndex;
          const resourceIdIndex = columns.findIndex(col => col.name === 'ResourceId');
          
          let totalCost = 0;
          const resourceCosts = {};
          
          rows.forEach(row => {
            const cost = parseFloat(row[useCostIndex]) || 0;
            const resourceId = row[resourceIdIndex] || 'Unknown';
            const resourceIdParts = resourceId.split('/');
            const resourceName = resourceIdParts[resourceIdParts.length - 1] || resourceId;
            
            totalCost += cost;
            resourceCosts[resourceName.toLowerCase()] = {
              cost,
              resourceId,
              name: resourceName
            };
          });
          
          return {
            resourceGroupName: resourceGroupName,
            totalCost,
            currency: 'USD',
            period: `Last ${days} days`,
            fromDate: fromDate,
            toDate: toDate,
            breakdown: Object.values(resourceCosts),
            note: 'Using cached cost data due to rate limiting - may be slightly outdated',
            method: 'Cached Data',
            cached: true
          };
        } else {
          console.warn('⚠️ No cached data available - returning zero cost data (non-fatal)');
          return {
            resourceGroupName: resourceGroupName,
            totalCost: 0,
            currency: 'USD',
            period: `Last ${days} days`,
            fromDate: fromDate,
            toDate: toDate,
            breakdown: [],
            note: 'Rate limit exceeded and no cached data available. Cost data unavailable but analysis will continue with resource metrics.',
            method: 'Rate Limited - No Cache',
            rateLimited: true
          };
        }
      }
      
      // For other errors, throw them
      throw error;
    }
  }

  // Mock data methods for fallback
  getMockSubscriptionSummary() {
    return {
      subscriptionId: this.subscriptionId || "demo-subscription-123",
      subscriptionName: "Demo Subscription (Mock)",
      tenantId: this.tenantId || "demo-tenant",
      totalResources: 25,
      resourceGroups: 12,
      resourceTypes: {
        "Microsoft.Web/sites": { count: 6, resources: [] },
        "Microsoft.Web/serverFarms": { count: 6, resources: [] },
        "Microsoft.Compute/virtualMachines": { count: 2, resources: [] },
        "Microsoft.Storage/storageAccounts": { count: 1, resources: [] },
        "Microsoft.Sql/servers": { count: 1, resources: [] },
        "microsoft.insights/components": { count: 3, resources: [] },
        "Microsoft.CognitiveServices/accounts": { count: 1, resources: [] },
        "Microsoft.Insights/actiongroups": { count: 1, resources: [] }
      },
      costTrend: "stable",
      lastUpdated: new Date().toISOString()
    };
  }

  getMockResources(filters = {}) {
    const mockResources = [
      {
        id: "/subscriptions/demo/resourceGroups/FEApp/providers/Microsoft.Web/sites/fe-app-prod",
        name: "fe-app-prod",
        type: "Microsoft.Web/sites",
        location: "East US",
        resourceGroup: "FEApp",
        tags: { environment: "production", owner: "frontend-team", purpose: "customer-facing" },
        status: "Running",
        cost: 45.50
      },
      {
        id: "/subscriptions/demo/resourceGroups/FEApp/providers/Microsoft.Web/serverFarms/fe-app-service-plan",
        name: "fe-app-service-plan",
        type: "Microsoft.Web/serverFarms",
        location: "East US",
        resourceGroup: "FEApp",
        tags: { environment: "production", tier: "premium" },
        status: "Active",
        cost: 45.50
      },
      {
        id: "/subscriptions/demo/resourceGroups/Micro_User_Services/providers/Microsoft.Web/sites/user-api-service",
        name: "user-api-service",
        type: "Microsoft.Web/sites",
        location: "West US 2",
        resourceGroup: "Micro_User_Services",
        tags: { environment: "production", owner: "backend-team", purpose: "user-management-api" },
        status: "Running",
        cost: 32.25
      },
      {
        id: "/subscriptions/demo/resourceGroups/Micro_User_Services/providers/Microsoft.Web/serverFarms/user-service-plan",
        name: "user-service-plan",
        type: "Microsoft.Web/serverFarms",
        location: "West US 2",
        resourceGroup: "Micro_User_Services",
        tags: { environment: "production", tier: "standard" },
        status: "Active",
        cost: 32.25
      },
      {
        id: "/subscriptions/demo/resourceGroups/RG-SmartDocs-AI/providers/Microsoft.Web/sites/smartdocs-ai-app",
        name: "smartdocs-ai-app",
        type: "Microsoft.Web/sites",
        location: "Central US",
        resourceGroup: "RG-SmartDocs-AI",
        tags: { environment: "production", owner: "ai-team", purpose: "document-processing" },
        status: "Running",
        cost: 67.80
      },
      {
        id: "/subscriptions/demo/resourceGroups/RG-SmartDocs-AI/providers/Microsoft.Web/serverFarms/smartdocs-ai-plan",
        name: "smartdocs-ai-plan",
        type: "Microsoft.Web/serverFarms",
        location: "Central US",
        resourceGroup: "RG-SmartDocs-AI",
        tags: { environment: "production", tier: "premium" },
        status: "Active",
        cost: 67.80
      },
      {
        id: "/subscriptions/demo/resourceGroups/nit-func-res/providers/Microsoft.Web/sites/nit-function-app",
        name: "nit-function-app",
        type: "Microsoft.Web/sites",
        location: "North Europe",
        resourceGroup: "nit-func-res",
        tags: { environment: "production", owner: "functions-team", purpose: "serverless-processing" },
        status: "Running",
        cost: 78.45
      },
      {
        id: "/subscriptions/demo/resourceGroups/nit-func-res/providers/Microsoft.Web/serverFarms/nit-function-plan",
        name: "nit-function-plan",
        type: "Microsoft.Web/serverFarms",
        location: "North Europe",
        resourceGroup: "nit-func-res",
        tags: { environment: "production", tier: "consumption" },
        status: "Active",
        cost: 78.45
      },
      {
        id: "/subscriptions/demo/resourceGroups/nit-smartdocs-rg/providers/Microsoft.Web/sites/nit-smartdocs-prod",
        name: "nit-smartdocs-prod",
        type: "Microsoft.Web/sites",
        location: "East US",
        resourceGroup: "nit-smartdocs-rg",
        tags: { environment: "production", owner: "smartdocs-team", purpose: "document-management" },
        status: "Running",
        cost: 23.60
      },
      {
        id: "/subscriptions/demo/resourceGroups/nit-smartdocsDev-RG/providers/Microsoft.Web/sites/nit-smartdocs-dev",
        name: "nit-smartdocs-dev",
        type: "Microsoft.Web/sites",
        location: "East US",
        resourceGroup: "nit-smartdocsDev-RG",
        tags: { environment: "development", owner: "smartdocs-team", purpose: "development-environment" },
        status: "Running",
        cost: 19.75
      },
      {
        id: "/subscriptions/demo/resourceGroups/prod-rg/providers/Microsoft.Compute/virtualMachines/vm-prod-01",
        name: "vm-prod-01",
        type: "Microsoft.Compute/virtualMachines",
        location: "East US",
        resourceGroup: "prod-rg",
        tags: { environment: "production", owner: "devops" },
        status: "Running",
        cost: 125.75
      },
      {
        id: "/subscriptions/demo/resourceGroups/prod-rg/providers/Microsoft.Storage/storageAccounts/storageprod01",
        name: "storageprod01",
        type: "Microsoft.Storage/storageAccounts",
        location: "East US",
        resourceGroup: "prod-rg",
        tags: { environment: "production", purpose: "data" },
        status: "Active",
        cost: 18.50
      },
      {
        id: "/subscriptions/demo/resourceGroups/dev-rg/providers/Microsoft.Compute/virtualMachines/vm-dev-01",
        name: "vm-dev-01",
        type: "Microsoft.Compute/virtualMachines",
        location: "West US 2",
        resourceGroup: "dev-rg",
        tags: { environment: "development", owner: "developers" },
        status: "Running",
        cost: 89.90
      },
      {
        id: "/subscriptions/demo/resourceGroups/FEAppDB/providers/Microsoft.Sql/servers/fe-app-sql-server",
        name: "fe-app-sql-server",
        type: "Microsoft.Sql/servers",
        location: "East US",
        resourceGroup: "FEAppDB",
        tags: { environment: "production", owner: "database-team", purpose: "frontend-database" },
        status: "Active",
        cost: 125.75
      },
      {
        id: "/subscriptions/demo/resourceGroups/Micro_users/providers/microsoft.insights/components/user-service-insights",
        name: "user-service-insights",
        type: "microsoft.insights/components",
        location: "West US 2",
        resourceGroup: "Micro_users",
        tags: { environment: "production", owner: "monitoring-team", purpose: "application-monitoring" },
        status: "Active",
        cost: 18.50
      },
      {
        id: "/subscriptions/demo/resourceGroups/ai-service-az/providers/Microsoft.CognitiveServices/accounts/ai-service-account",
        name: "ai-service-account",
        type: "Microsoft.CognitiveServices/accounts",
        location: "Central US",
        resourceGroup: "ai-service-az",
        tags: { environment: "production", owner: "ai-team", purpose: "cognitive-services" },
        status: "Active",
        cost: 89.90
      },
      {
        id: "/subscriptions/demo/resourceGroups/azureapp-auto-alerts-b40c48-suchitroy3_gmail_com/providers/Microsoft.Insights/actiongroups/auto-alerts-group",
        name: "auto-alerts-group",
        type: "Microsoft.Insights/actiongroups",
        location: "East US",
        resourceGroup: "azureapp-auto-alerts-b40c48-suchitroy3_gmail_com",
        tags: { environment: "production", owner: "monitoring-team", purpose: "alerting" },
        status: "Active",
        cost: 12.30
      },
      {
        id: "/subscriptions/demo/resourceGroups/workwithcopilot/providers/microsoft.insights/components/copilot-insights",
        name: "copilot-insights",
        type: "microsoft.insights/components",
        location: "North Europe",
        resourceGroup: "workwithcopilot",
        tags: { environment: "production", owner: "copilot-team", purpose: "copilot-monitoring" },
        status: "Active",
        cost: 34.20
      }
    ];

    let filtered = mockResources;
    
    if (filters.type) {
      filtered = filtered.filter(r => r.type.toLowerCase().includes(filters.type.toLowerCase()));
    }
    
    if (filters.location) {
      filtered = filtered.filter(r => r.location.toLowerCase().includes(filters.location.toLowerCase()));
    }
    
    if (filters.resourceGroup) {
      filtered = filtered.filter(r => r.resourceGroup.toLowerCase().includes(filters.resourceGroup.toLowerCase()));
    }

    return filtered;
  }

  getMockResourceGroups() {
    return [
      { id: "prod-rg", name: "prod-rg", location: "East US" },
      { id: "dev-rg", name: "dev-rg", location: "West US 2" },
      { id: "backup-rg", name: "backup-rg", location: "East US" }
    ];
  }

  getMockCosts(timeframe = 'Last30Days') {
    // Generate realistic mock costs based on actual resource types
    const mockCosts = [
      {
        resourceType: "Microsoft.Web/serverFarms",
        resourceGroup: "FEApp",
        cost: 45.50,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.Sql/servers",
        resourceGroup: "FEAppDB",
        cost: 125.75,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.Web/serverFarms",
        resourceGroup: "Micro_User_Services",
        cost: 32.25,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "microsoft.insights/components",
        resourceGroup: "Micro_users",
        cost: 18.50,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.Web/serverFarms",
        resourceGroup: "RG-SmartDocs-AI",
        cost: 67.80,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.CognitiveServices/accounts",
        resourceGroup: "ai-service-az",
        cost: 89.90,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.Insights/actiongroups",
        resourceGroup: "azureapp-auto-alerts-b40c48-suchitroy3_gmail_com",
        cost: 12.30,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.Web/serverFarms",
        resourceGroup: "nit-func-res",
        cost: 78.45,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.Web/sites",
        resourceGroup: "nit-smartdocs-rg",
        cost: 23.60,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "Microsoft.Web/sites",
        resourceGroup: "nit-smartdocsDev-RG",
        cost: 19.75,
        currency: "USD",
        date: new Date().toISOString()
      },
      {
        resourceType: "microsoft.insights/components",
        resourceGroup: "workwithcopilot",
        cost: 34.20,
        currency: "USD",
        date: new Date().toISOString()
      }
    ];

    const totalCost = mockCosts.reduce((sum, cost) => sum + cost.cost, 0);

    return {
      totalCost: totalCost,
      currency: "USD",
      timeframe: timeframe,
      costs: mockCosts,
      summary: Object.values(mockCosts.reduce((acc, cost) => {
        if (!acc[cost.resourceType]) {
          acc[cost.resourceType] = {
            resourceType: cost.resourceType,
            totalCost: 0,
            count: 0,
            resources: []
          };
        }
        acc[cost.resourceType].totalCost += cost.cost;
        acc[cost.resourceType].count += 1;
        acc[cost.resourceType].resources.push(cost);
        return acc;
      }, {})),
      lastUpdated: new Date().toISOString()
    };
  }

  getMockRecommendations() {
    return [
      {
        id: "rec-1",
        category: "Cost",
        impact: "Medium",
        description: "Right-size underutilized VMs",
        solution: "Consider downsizing vm-dev-01 to a smaller SKU"
      },
      {
        id: "rec-2",
        category: "Security",
        impact: "High",
        description: "Enable encryption for storage accounts",
        solution: "Enable Azure Storage Service Encryption"
      }
    ];
  }

  getMockLocations() {
    return ["East US", "West US 2", "Central US", "North Europe"];
  }

  getMockResourceTypes() {
    return [
      "Microsoft.Web/sites",
      "Microsoft.Web/serverFarms",
      "Microsoft.Compute/virtualMachines",
      "Microsoft.Storage/storageAccounts",
      "Microsoft.Sql/servers",
      "microsoft.insights/components",
      "Microsoft.CognitiveServices/accounts",
      "Microsoft.Insights/actiongroups"
    ];
  }

  getMockCostTrends(days = 30) {
    const trends = [];
    const baseCost = 15; // Base daily cost
    const variance = 5; // Daily variance
    
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      
      // Generate realistic daily cost with some variance
      const dailyCost = baseCost + (Math.random() * variance * 2 - variance);
      
      trends.push({
        date: date.toISOString().split('T')[0],
        cost: Math.round(dailyCost * 100) / 100
      });
    }
    
    const totalCost = trends.reduce((sum, item) => sum + item.cost, 0);
    
    return {
      timeframe: `${days} days`,
      currency: 'USD',
      trends: trends,
      totalCost: totalCost
    };
  }

  processResourceTypes(resources) {
    const processed = {};
    
    resources.forEach(resource => {
      const type = resource.type;
      if (!processed[type]) {
        processed[type] = { count: 0, resources: [] };
      }
      processed[type].count += 1;
      processed[type].resources.push(resource);
    });
    
    return processed;
  }

  isReady() {
    return this.isInitialized;
  }

  /**
   * Get resource metrics (CPU, Memory, Network) from Azure Monitor
   * @param {string} resourceId - Azure resource ID
   * @param {string[]} metricNames - Optional array of metric names to fetch
   * @param {number} days - Number of days to fetch metrics for (default 30)
   * @param {boolean} comprehensive - If true, fetch comprehensive metrics based on resource type (default false)
   */
  async getResourceMetrics(resourceId, metricNames = ['Percentage CPU', 'Available Memory Bytes'], days = 30, comprehensive = false) {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        console.log('⚠️ Azure service not initialized, returning mock metrics');
        return this.getMockResourceMetrics(resourceId, metricNames, days);
      }

      // Calculate time range
      const endTime = new Date();
      const startTime = new Date(endTime.getTime() - days * 24 * 60 * 60 * 1000);
      
      // Determine resource type from resourceId to select appropriate metrics
      const resourceType = resourceId.split('/providers/')[1]?.split('/')[0] || '';
      
      // Map metric names based on resource type
      let azureMetricNames = metricNames;
      
      // If comprehensive mode, fetch all relevant metrics for the resource type
      // Using official Azure Monitor metric names from Microsoft documentation
      if (comprehensive) {
        if (resourceType.includes('sites')) {
          // Web Apps - Official metrics from Microsoft.Web/sites
          azureMetricNames = [
            'MemoryWorkingSet',   // Memory usage in bytes
            'Http2xx',            // Successful requests
            'Http3xx',            // Redirects
            'Http4xx',            // Client errors
            'Http5xx',            // Server errors
            'Requests',           // Total requests
            'HttpResponseTime',   // Response time (correct name!)
            'AppConnections'      // Active connections
          ];
        } else if (resourceType.includes('virtualMachines')) {
          // Virtual Machines - Official metrics from Microsoft.Compute/virtualMachines
          azureMetricNames = [
            'Percentage CPU',
            'Available Memory Bytes',
            'OS Disk Read Bytes/sec',
            'OS Disk Write Bytes/sec',
            'Network In Total',
            'Network Out Total'
          ];
        } else if (resourceType.includes('Sql')) {
          // SQL Database - Official metrics
          azureMetricNames = [
            'cpu_percent',
            'dtu_consumption_percent',
            'storage_percent',
            'connection_successful',
            'connection_failed'
          ];
        } else if (resourceType.includes('Storage')) {
          // Storage Account - Official metrics
          azureMetricNames = [
            'UsedCapacity',
            'Transactions',
            'Ingress',
            'Egress'
          ];
        } else if (resourceType.includes('serverFarms')) {
          // App Service Plans - Official metrics from Microsoft.Web/serverFarms
          azureMetricNames = [
            'CpuPercentage',
            'MemoryPercentage',
            'HttpQueueLength',
            'BytesReceived',      // Data In (available for App Service Plans)
            'BytesSent'           // Data Out (available for App Service Plans)
          ];
        } else if (resourceType.includes('Redis')) {
          // Redis Cache metrics
          azureMetricNames = ['percentProcessorTime', 'connectedclients'];
        } else {
          // Default: no metrics for unsupported types (Network, Disks, etc.)
          azureMetricNames = [];
        }
      } else {
        // Non-comprehensive mode - use basic metrics for each resource type
        if (resourceType.includes('Sql')) {
          // SQL Database metrics
          azureMetricNames = ['cpu_percent', 'storage_percent'];
        } else if (resourceType.includes('DBforPostgreSQL')) {
          // PostgreSQL Flexible Server metrics (correct names)
          azureMetricNames = ['cpu_percent', 'memory_percent', 'active_connections', 'storage_percent'];
        } else if (resourceType.includes('Storage')) {
          // Storage Account metrics
          azureMetricNames = ['UsedCapacity', 'Transactions'];
        } else if (resourceType.includes('Redis')) {
          // Redis Cache metrics
          azureMetricNames = ['percentProcessorTime', 'connectedclients'];
        } else if (resourceType.includes('sites')) {
          // Web App metrics (correct names for Microsoft.Web/sites)
          azureMetricNames = ['MemoryWorkingSet', 'Http2xx', 'Http5xx', 'Requests'];
        } else if (resourceType.includes('serverFarms')) {
          // App Service Plan metrics (correct names for Microsoft.Web/serverFarms)
          azureMetricNames = ['CpuPercentage', 'MemoryPercentage'];
        } else if (resourceType.includes('virtualMachines')) {
          // VM metrics
          azureMetricNames = ['Percentage CPU', 'Available Memory Bytes'];
        } else {
          // Default: skip metrics for unsupported types
          azureMetricNames = [];
        }
      }
      
      // Skip API call if no valid metrics for this resource type
      if (azureMetricNames.length === 0) {
        console.log(`ℹ️ No metrics available for resource type: ${resourceType}`);
        return {
          resourceId,
          period: `Last ${days} days`,
          metrics: {},
          success: true,
          note: 'Resource type does not support metrics'
        };
      }
      
      // Build metrics query
      const metrics = azureMetricNames.map(metric => ({
        name: { value: metric },
        aggregation: 'Average',
        timeGrain: 'PT1H' // 1 hour intervals
      }));

      const query = {
        timespan: `${startTime.toISOString()}/${endTime.toISOString()}`,
        interval: 'PT1H',
        metricnames: azureMetricNames.join(','),
        aggregation: 'Average'
      };

      // Get metrics from Azure Monitor API
      // Note: resourceId should NOT be encoded as it's already a valid Azure path
      const url = `https://management.azure.com${resourceId}/providers/Microsoft.Insights/metrics`;
      
      const token = await this.getAccessToken();
      
      // #region agent log
      fetch('http://127.0.0.1:7242/ingest/22726653-7a75-45b6-9683-9e067242658b',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'azureService.js:1606',message:'Metrics API call details',data:{resourceId,resourceType:resourceId.split('/providers/')[1]?.split('/')[0],comprehensive,metricNames:azureMetricNames,url,queryParams:query},timestamp:Date.now(),sessionId:'debug-session',hypothesisId:'A,B,C'})}).catch(()=>{});
      // #endregion
      
      try {
        const response = await axios.get(url, {
          params: {
            'api-version': '2018-01-01',
            ...query
          },
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          timeout: 30000 // 30 second timeout
        });

      if (response.data && response.data.value) {
        const metricsData = {};
        
        // Define which metrics are counters (should be summed, not averaged)
        const counterMetrics = [
          'Requests', 'Http2xx', 'Http3xx', 'Http4xx', 'Http5xx',
          'BytesReceived', 'BytesSent',
          'Network In Total', 'Network Out Total',
          'OS Disk Read Bytes/sec', 'OS Disk Write Bytes/sec',
          'Transactions', 'Ingress', 'Egress',
          'connection_successful', 'connection_failed'
        ];
        
        response.data.value.forEach(metric => {
          const metricName = metric.name.value;
          const timeseries = metric.timeseries || [];
          const isCounter = counterMetrics.some(cm => metricName.includes(cm) || metricName === cm);
          
          if (timeseries.length > 0 && timeseries[0].data) {
            // For counters, use total; for others, use average
            const dataPoints = isCounter 
              ? timeseries[0].data.filter(dp => dp.total !== null && dp.total !== undefined)
              : timeseries[0].data.filter(dp => dp.average !== null && dp.average !== undefined);
            
            if (dataPoints.length > 0) {
              if (isCounter) {
                // For counters, sum all values and calculate statistics
                const values = dataPoints.map(dp => dp.total).filter(v => !isNaN(v) && isFinite(v));
                const total = values.reduce((a, b) => a + b, 0);
                
                if (values.length > 0) {
                  metricsData[metricName] = {
                    total: total,
                    average: total / values.length, // Average per data point
                    max: Math.max(...values),
                    min: Math.min(...values),
                    count: values.length,
                    dataPoints: dataPoints.map(dp => ({
                      timestamp: dp.timeStamp,
                      value: dp.total
                    }))
                  };
                }
              } else {
                // For gauges, calculate average, max, min
                const values = dataPoints.map(dp => dp.average).filter(v => !isNaN(v) && isFinite(v));
                
                if (values.length > 0) {
                  const avg = values.reduce((a, b) => a + b, 0) / values.length;
                  
                  // For ResponseTime, calculate percentiles
                  let p95 = null, p99 = null;
                  if (metricName === 'ResponseTime' && values.length > 0) {
                    const sorted = [...values].sort((a, b) => a - b);
                    p95 = sorted[Math.floor(sorted.length * 0.95)];
                    p99 = sorted[Math.floor(sorted.length * 0.99)];
                  }
                  
                  metricsData[metricName] = {
                    average: avg,
                    max: Math.max(...values),
                    min: Math.min(...values),
                    ...(p95 !== null && { p95 }),
                    ...(p99 !== null && { p99 }),
                    dataPoints: dataPoints.map(dp => ({
                      timestamp: dp.timeStamp,
                      value: dp.average
                    }))
                  };
                }
              }
            }
          }
        });

        return {
          resourceId,
          period: `Last ${days} days`,
          metrics: metricsData,
          success: Object.keys(metricsData).length > 0,
          note: Object.keys(metricsData).length > 0 ? 'Metrics retrieved successfully' : 'No valid metrics data available'
        };
      }

      return {
        resourceId,
        period: `Last ${days} days`,
        metrics: {},
        success: false,
        note: 'No metrics data in response'
      };
      } catch (apiError) {
        // #region agent log
        fetch('http://127.0.0.1:7242/ingest/22726653-7a75-45b6-9683-9e067242658b',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'azureService.js:1668',message:'Metrics API error',data:{resourceId:resourceId.split('/').pop(),resourceType:resourceId.split('/providers/')[1]?.split('/')[0],status:apiError.response?.status,errorData:apiError.response?.data,errorMessage:apiError.message,url,queryParams:query},timestamp:Date.now(),sessionId:'debug-session',hypothesisId:'A,B,C,E'})}).catch(()=>{});
        // #endregion
        
        // If 404 or resource doesn't support metrics, return empty but don't fail
        if (apiError.response?.status === 404) {
          console.log(`ℹ️ Metrics not available for ${resourceId.split('/').pop()} (resource may not support metrics)`);
          return {
            resourceId,
            period: `Last ${days} days`,
            metrics: {},
            success: false,
            note: 'Resource does not support metrics API'
          };
        }
        throw apiError; // Re-throw other errors
      }
    } catch (error) {
      console.error(`❌ Failed to get resource metrics for ${resourceId.split('/').pop()}:`, error.message);
      return {
        resourceId,
        period: `Last ${days} days`,
        metrics: {},
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Get resource configuration (SKU, size, properties)
   */
  async getResourceConfiguration(resourceId) {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        console.log('⚠️ Azure service not initialized, returning mock configuration');
        return this.getMockResourceConfiguration(resourceId);
      }

      const token = await this.getAccessToken();
      // Note: resourceId should NOT be encoded as it's already a valid Azure path
      
      const url = `https://management.azure.com${resourceId}`;
      
      // Use resource-type-specific API versions (based on Azure API documentation)
      const resourceType = resourceId.split('/providers/')[1]?.split('/')[0];
      const resourceSubType = resourceId.split('/providers/')[1]?.split('/').slice(1, 2).join('/');
      
      let apiVersion = '2021-04-01'; // default
      
      if (resourceType === 'Microsoft.Web') {
        apiVersion = '2022-03-01';
      } else if (resourceType === 'Microsoft.Compute') {
        // Different API versions for different Compute resources
        if (resourceSubType === 'disks') {
          apiVersion = '2025-01-02'; // Latest for disks
        } else {
          apiVersion = '2023-03-01'; // For VMs
        }
      } else if (resourceType === 'Microsoft.Sql') {
        apiVersion = '2021-11-01';
      } else if (resourceType === 'Microsoft.DBforPostgreSQL') {
        apiVersion = '2024-08-01'; // Latest stable for PostgreSQL Flexible Server
      } else if (resourceType === 'Microsoft.Storage') {
        apiVersion = '2023-01-01';
      } else if (resourceType === 'Microsoft.Network') {
        apiVersion = '2023-05-01';
      }
      
      // #region agent log
      fetch('http://127.0.0.1:7242/ingest/22726653-7a75-45b6-9683-9e067242658b',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'azureService.js:1779',message:'Configuration API call',data:{resourceId,resourceType,url,apiVersion},timestamp:Date.now(),sessionId:'debug-session',hypothesisId:'F'})}).catch(()=>{});
      // #endregion
      
      // Get resource details
      try {
        const response = await axios.get(url, {
          params: { 'api-version': apiVersion },
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          }
        });

        const resource = response.data;
        const actualResourceType = resource.type;
      
        // Extract configuration based on resource type
        const config = {
          resourceId,
          resourceName: resource.name,
          resourceType: actualResourceType,
          location: resource.location,
          sku: resource.sku || null,
          properties: resource.properties || {},
          tags: resource.tags || {}
        };

        // Extract specific SKU/size information based on resource type
        if (actualResourceType.includes('virtualMachines')) {
          config.vmSize = resource.properties?.hardwareProfile?.vmSize;
          config.osType = resource.properties?.storageProfile?.osDisk?.osType;
          config.numberOfCores = resource.properties?.hardwareProfile?.vmSize?.match(/\d+/)?.[0];
        } else if (actualResourceType.includes('serverFarms') || actualResourceType.includes('hostingEnvironments')) {
          config.sku = resource.sku;
          config.numberOfWorkers = resource.properties?.numberOfWorkers || resource.sku?.capacity;
        } else if (actualResourceType.includes('sites')) {
          config.appServicePlanId = resource.properties?.serverFarmId;
          config.runtime = resource.properties?.siteConfig?.linuxFxVersion || resource.properties?.siteConfig?.windowsFxVersion;
        } else if (actualResourceType.includes('servers/databases')) {
          config.edition = resource.properties?.edition;
          config.serviceLevelObjective = resource.properties?.serviceLevelObjective;
          config.maxSizeBytes = resource.properties?.maxSizeBytes;
        }

        return {
          success: true,
          configuration: config
        };
      } catch (apiError) {
        // #region agent log
        fetch('http://127.0.0.1:7242/ingest/22726653-7a75-45b6-9683-9e067242658b',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'azureService.js:1831',message:'Configuration API error',data:{resourceId:resourceId.split('/').pop(),fullResourceId:resourceId,status:apiError.response?.status,errorData:apiError.response?.data,errorMessage:apiError.message,url,apiVersion},timestamp:Date.now(),sessionId:'debug-session',hypothesisId:'F'})}).catch(()=>{});
        // #endregion
        throw apiError;
      }
    } catch (error) {
      console.error('❌ Failed to get resource configuration:', error.message);
      return {
        success: false,
        error: error.message,
        configuration: null
      };
    }
  }

  /**
   * Comprehensive cost analysis for a resource group
   * Fetches cost, metrics, and configuration for all resources
   * Focuses on resources with actual costs and provides actionable insights
   */
  async analyzeResourceGroupCosts(resourceGroupName, days = 30) {
    try {
      console.log(`🔍 Starting comprehensive cost analysis for: ${resourceGroupName}`);
      
      // Step 1: Get cost data (with graceful error handling for rate limiting)
      console.log('📊 Step 1: Fetching cost data...');
      let costData = null;
      try {
        costData = await this.getResourceGroupCosts(resourceGroupName, days);
      } catch (costError) {
        // Handle rate limiting gracefully - continue analysis without cost data
        console.warn('⚠️ Cost data fetch failed (non-fatal), continuing with resource analysis:', costError.message);
        costData = {
          resourceGroupName: resourceGroupName,
          totalCost: 0,
          currency: 'USD',
          period: `Last ${days} days`,
          breakdown: [],
          note: 'Cost data unavailable due to API rate limiting or other error',
          error: costError.message
        };
      }
      
      // Step 2: Get all resources in the resource group INCLUDING NESTED RESOURCES
      console.log('📦 Step 2: Fetching resources for resource group:', resourceGroupName);
      const allResources = await this.getResources({ resourceGroup: resourceGroupName });
      
      // ENHANCED: Fetch nested resources (databases, etc.)
      console.log('🔍 Fetching nested resources (databases, etc.)...');
      const nestedResources = await this.getNestedResources(resourceGroupName);
      const allResourcesWithNested = [...allResources, ...nestedResources];
      
      // Filter to ensure we only have resources from the selected resource group
      // Note: Azure resource group names are case-insensitive
      const filteredResources = allResourcesWithNested.filter(r => {
        // Extract resource group from resource ID
        const rgFromId = r.id.split('/resourceGroups/')[1]?.split('/')[0];
        const resourceRG = r.resourceGroup;
        
        // Case-insensitive comparison
        return (rgFromId && rgFromId.toLowerCase() === resourceGroupName.toLowerCase()) || 
               (resourceRG && resourceRG.toLowerCase() === resourceGroupName.toLowerCase());
      });
      
      console.log(`📊 Total resources: ${filteredResources.length} (${allResources.length} direct + ${nestedResources.length} nested)`);
      
      // Step 3: Create a better cost lookup map with multiple matching strategies
      const costMap = new Map();
      costData.breakdown.forEach(costItem => {
        // Normalize resource ID for matching
        const normalizedId = costItem.resourceId?.toLowerCase() || '';
        const normalizedName = costItem.resourceName?.toLowerCase() || '';
        const parentResource = costItem.parentResource?.toLowerCase() || null;
        
        // Store by full resource ID (most accurate)
        if (normalizedId) {
          costMap.set(normalizedId, costItem);
        }
        
        // Store by resource name for fallback matching
        if (normalizedName) {
          costMap.set(normalizedName, costItem);
        }
        
        // For nested resources, also store by parent/child combination
        // e.g., "server/database" for SQL databases
        if (parentResource && normalizedName) {
          costMap.set(`${parentResource}/${normalizedName}`, costItem);
        }
        
        // Store by last segment of resource ID (for flexible matching)
        const idSegments = normalizedId.split('/');
        if (idSegments.length > 0) {
          const lastSegment = idSegments[idSegments.length - 1];
          if (lastSegment && lastSegment !== normalizedName) {
            costMap.set(lastSegment, costItem);
          }
        }
      });
      
      console.log(`💰 Cost map created with ${costMap.size} entries from ${costData.breakdown.length} cost items`);
      
      // Log top 10 cost items for debugging
      const topCosts = costData.breakdown
        .sort((a, b) => b.totalCost - a.totalCost)
        .slice(0, 10);
      console.log(`📊 Top 10 cost items:`);
      topCosts.forEach((item, idx) => {
        console.log(`   ${idx + 1}. ${item.resourceName} (${item.resourceType}): $${item.totalCost.toFixed(2)}`);
      });
      
      // Step 4: For each resource, get metrics and configuration
      console.log(`⚙️ Step 3: Processing ${filteredResources.length} resources...`);
      const analysisData = {
        resourceGroupName,
        period: `Last ${days} days`,
        totalCost: costData.totalCost,
        currency: costData.currency,
        fromDate: costData.fromDate,
        toDate: costData.toDate,
        resources: []
      };

      // Process resources in batches to avoid overwhelming the API
      // Smaller batches and delays to prevent rate limiting
      const batchSize = 3; // Reduced from 5 to 3
      const batchDelay = 1500; // 1.5 seconds between batches
      let processedCount = 0;
      
      for (let i = 0; i < filteredResources.length; i += batchSize) {
        const batch = filteredResources.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;
        const totalBatches = Math.ceil(filteredResources.length / batchSize);
        
        console.log(`🔄 Processing batch ${batchNumber}/${totalBatches} (${batch.length} resources)...`);
        
        await Promise.all(batch.map(async (resource, batchIdx) => {
          try {
            // Get resource properties if not already available (needed for serverFarmId, etc.)
            if (!resource.properties && resource.id) {
              try {
                const configResult = await this.getResourceConfiguration(resource.id);
                if (configResult.success && configResult.configuration) {
                  resource.properties = configResult.configuration.properties || resource.properties || {};
                  resource.configuration = configResult.configuration;
                }
              } catch (propError) {
                // Continue without properties
              }
            }
            
            // IMPROVED: Multi-strategy cost matching logic
            let resourceCost = null;
            const normalizedResourceId = resource.id.toLowerCase();
            const normalizedResourceName = resource.name.toLowerCase();
            
            // Strategy 1: Match by full resource ID (most accurate)
            resourceCost = costMap.get(normalizedResourceId);
            
            // Strategy 2: Match by resource name
            if (!resourceCost || resourceCost.totalCost === 0) {
              resourceCost = costMap.get(normalizedResourceName);
            }
            
            // Strategy 3: For nested resources (e.g., databases), try parent/child combination
            if (!resourceCost || resourceCost.totalCost === 0) {
              const idParts = normalizedResourceId.split('/');
              if (idParts.length > 2) {
                const parentName = idParts[idParts.length - 3];
                const childName = idParts[idParts.length - 1];
                if (parentName && childName) {
                  resourceCost = costMap.get(`${parentName}/${childName}`);
                }
              }
            }
            
            // Strategy 4: Try matching by last segment of resource ID
            if (!resourceCost || resourceCost.totalCost === 0) {
              const lastSegment = normalizedResourceId.split('/').pop();
              if (lastSegment) {
                resourceCost = costMap.get(lastSegment);
              }
            }
            
            // Strategy 5: Partial match (for cases where IDs might have slight variations)
            if (!resourceCost || resourceCost.totalCost === 0) {
              for (const [key, value] of costMap.entries()) {
                // Check if resource ID ends with the cost key (for nested resources)
                if (normalizedResourceId.endsWith(key) || key.endsWith(normalizedResourceId.split('/').pop())) {
                  resourceCost = value;
                  break;
                }
              }
            }
            
            // Strategy 6: Handle cost aggregation at parent level (e.g., App Service Plan costs)
            // If this is a Web App and we have an App Service Plan cost, distribute it
            if ((!resourceCost || resourceCost.totalCost === 0) && resource.type.includes('sites')) {
              // Try to find App Service Plan costs
              const appServicePlanId = resource.properties?.serverFarmId || resource.configuration?.appServicePlanId;
              if (appServicePlanId) {
                const planCost = costMap.get(appServicePlanId.toLowerCase());
                if (planCost && planCost.totalCost > 0) {
                  // Find all Web Apps using this plan to distribute cost
                  const appsUsingPlan = filteredResources.filter(r => 
                    (r.properties?.serverFarmId || r.configuration?.appServicePlanId) === appServicePlanId
                  );
                  if (appsUsingPlan.length > 0) {
                    resourceCost = {
                      ...planCost,
                      totalCost: planCost.totalCost / appsUsingPlan.length, // Distribute evenly
                      distributed: true,
                      originalCost: planCost.totalCost
                    };
                  }
                }
              }
            }
            
            const monthlyCost = resourceCost?.totalCost || 0;
            
            // Log successful matches for debugging (first 5 cost-generating resources)
            processedCount++;
            if (monthlyCost > 0 && processedCount <= 5) {
              const matchMethod = resourceCost.resourceId?.toLowerCase() === resource.id.toLowerCase() 
                ? 'full ID' 
                : resourceCost.resourceName?.toLowerCase() === resource.name.toLowerCase()
                ? 'name'
                : 'partial';
              console.log(`✅ Cost matched for ${resource.name}: ₹${(monthlyCost * 83).toFixed(2)} (matched via ${matchMethod})`);
            }
            
            // Skip resources with zero cost (unless explicitly requested)
            // We'll add them at the end if needed, but focus on cost-generating resources
            
            // Get metrics for ALL billable resource types (not just those with costs)
            // This ensures we have utilization data for optimization recommendations
            let metrics = null;
            const isBillableType = resource.type.includes('virtualMachines') || 
                                   resource.type.includes('serverFarms') || 
                                   resource.type.includes('sites') ||
                                   resource.type.includes('Sql') ||
                                   resource.type.includes('Storage') ||
                                   resource.type.includes('CognitiveServices') ||
                                   resource.type.includes('ContainerInstance') ||
                                   resource.type.includes('Redis') ||
                                   resource.type.includes('PostgreSQL') ||
                                   resource.type.includes('MySQL') ||
                                   resource.type.includes('CosmosDB');
            
            // Fetch metrics for all billable types, regardless of cost
            // This is critical for optimization recommendations
            if (isBillableType) {
              try {
                // Determine appropriate metrics based on resource type
                let metricNames = ['Percentage CPU', 'Available Memory Bytes'];
                if (resource.type.includes('Sql')) {
                  metricNames = ['cpu_percent', 'dtu_consumption_percent', 'storage_percent'];
                } else if (resource.type.includes('Storage')) {
                  metricNames = ['UsedCapacity', 'Transactions'];
                } else if (resource.type.includes('Redis')) {
                  metricNames = ['percentProcessorTime', 'connectedclients'];
                } else if (resource.type.includes('sites')) {
                  metricNames = ['CpuPercentage', 'MemoryPercentage', 'Http2xx', 'Http5xx'];
                }
                
                metrics = await this.getResourceMetrics(resource.id, metricNames, days);
                
                if (metrics && metrics.metrics && Object.keys(metrics.metrics).length > 0) {
                  console.log(`✅ Metrics fetched for ${resource.name}: ${Object.keys(metrics.metrics).join(', ')}`);
                }
              } catch (metricError) {
                console.log(`⚠️ Could not fetch metrics for ${resource.name} (${resource.type}): ${metricError.message}`);
                // Don't fail the whole process if metrics fail
              }
            }

            // Get configuration for ALL resources (needed for SKU/size information)
            let configuration = null;
            try {
              const configResult = await this.getResourceConfiguration(resource.id);
              if (configResult.success) {
                configuration = configResult.configuration;
              } else {
                console.log(`⚠️ Configuration fetch failed for ${resource.name}: ${configResult.error}`);
              }
            } catch (configError) {
              console.log(`⚠️ Could not fetch configuration for ${resource.name}: ${configError.message}`);
            }

            // Calculate CPU and memory metrics from various metric names
            let avgCpu = null;
            let maxCpu = null;
            let avgMemoryUsedPercent = null;

            if (metrics && metrics.metrics && Object.keys(metrics.metrics).length > 0) {
              // Try different CPU metric names (order matters - try most common first)
              const cpuMetric = metrics.metrics['Percentage CPU'] || 
                               metrics.metrics['CpuPercentage'] ||
                               metrics.metrics['cpu_percent'] || 
                               metrics.metrics['percentProcessorTime'] ||
                               metrics.metrics['dtu_consumption_percent'];
              
              if (cpuMetric && cpuMetric.average !== null && cpuMetric.average !== undefined) {
                avgCpu = Math.round(cpuMetric.average * 10) / 10;
                maxCpu = Math.round(cpuMetric.max * 10) / 10;
              }

              // Try different memory metric names
              const memoryMetric = metrics.metrics['MemoryPercentage'] ||
                                  metrics.metrics['memory_percent'] ||
                                  metrics.metrics['Available Memory Bytes'];
              
              if (memoryMetric && memoryMetric.average !== null && memoryMetric.average !== undefined) {
                // If it's already a percentage (0-100)
                if (memoryMetric.average <= 100 && memoryMetric.average >= 0) {
                  avgMemoryUsedPercent = Math.round(memoryMetric.average * 10) / 10;
                } else if (memoryMetric.average > 100) {
                  // It's a raw value, try to convert (this is approximate)
                  // For App Services, MemoryPercentage is already a percentage
                  avgMemoryUsedPercent = null; // Can't reliably convert without knowing total memory
                }
              }
            }

            analysisData.resources.push({
              id: resource.id,
              name: resource.name,
              type: resource.type,
              location: resource.location,
              monthlyCost: monthlyCost,
              metrics: metrics?.metrics || null,
              configuration: configuration,
              avgCpu: avgCpu,
              maxCpu: maxCpu,
              avgMemoryUsedPercent: avgMemoryUsedPercent,
              parentResource: resource.parentResource || null,
              costMatched: resourceCost ? true : false,
              costDistribution: resourceCost?.distributed || false
            });
          } catch (error) {
            console.error(`❌ Error processing resource ${resource.name}:`, error.message);
          }
        }));

        processedCount += batch.length;
        
        // Add delay between batches to prevent rate limiting
        if (i + batchSize < filteredResources.length) {
          console.log(`⏳ Waiting ${batchDelay}ms before next batch... (${processedCount}/${filteredResources.length} processed)`);
          await new Promise(resolve => setTimeout(resolve, batchDelay));
        }
      }

      // Step 5: Sort by cost (highest first) and separate cost-generating vs zero-cost resources
      analysisData.resources.sort((a, b) => b.monthlyCost - a.monthlyCost);
      
      const costGeneratingResources = analysisData.resources.filter(r => r.monthlyCost > 0);
      const zeroCostResources = analysisData.resources.filter(r => r.monthlyCost === 0);
      
      // Prioritize cost-generating resources, but include zero-cost for completeness
      // Limit zero-cost resources to top 20 to avoid clutter
      analysisData.resources = [
        ...costGeneratingResources,
        ...zeroCostResources.slice(0, 20)
      ];
      
      // Add summary statistics
      analysisData.summary = {
        totalResources: filteredResources.length,
        costGeneratingResources: costGeneratingResources.length,
        zeroCostResources: zeroCostResources.length,
        totalCostFromResources: costGeneratingResources.reduce((sum, r) => sum + r.monthlyCost, 0),
        topCostResources: costGeneratingResources.slice(0, 10).map(r => ({
          name: r.name,
          type: r.type,
          cost: r.monthlyCost
        }))
      };

      console.log(`✅ Cost analysis complete:`);
      console.log(`   - Total resources: ${analysisData.summary.totalResources}`);
      console.log(`   - Cost-generating: ${analysisData.summary.costGeneratingResources}`);
      console.log(`   - Total cost from resources: $${analysisData.summary.totalCostFromResources.toFixed(2)}`);
      console.log(`   - API total cost: $${costData.totalCost.toFixed(2)}`);
      
      return analysisData;
    } catch (error) {
      console.error('❌ Failed to analyze resource group costs:', error.message);
      throw error;
    }
  }

  /**
   * Get comprehensive metrics for all resources in a resource group
   * Fetches detailed usage metrics (traffic, requests, response times, etc.) for last 30 days
   * @param {string} resourceGroupName - Name of the resource group
   * @param {number} days - Number of days to fetch metrics for (default 30)
   * @returns {Object} Comprehensive metrics data for all resources
   */
  async getComprehensiveResourceGroupMetrics(resourceGroupName, days = 30) {
    try {
      console.log(`📊 Fetching comprehensive metrics for resource group: ${resourceGroupName} (${days} days)`);
      
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        console.log('⚠️ Azure service not initialized, returning empty metrics');
        return {};
      }

      // Get all resources in the resource group (with error handling)
      let allResources = [];
      try {
        allResources = await this.getResources({ resourceGroup: resourceGroupName });
        console.log(`📦 Found ${allResources.length} direct resources`);
      } catch (resourcesError) {
        console.error('⚠️ Failed to get resources, continuing with empty list:', resourcesError.message);
        allResources = [];
      }
      
      // Also get nested resources (databases, etc.) - this is optional
      let nestedResources = [];
      try {
        nestedResources = await this.getNestedResources(resourceGroupName);
        console.log(`📦 Found ${nestedResources.length} nested resources`);
      } catch (nestedError) {
        console.error('⚠️ Failed to get nested resources, continuing without them:', nestedError.message);
        nestedResources = [];
      }
      
      const allResourcesWithNested = [...allResources, ...nestedResources];
      
      // Filter to ensure we only have resources from the selected resource group
      const filteredResources = allResourcesWithNested.filter(r => {
        const rgFromId = r.id.split('/resourceGroups/')[1]?.split('/')[0];
        return rgFromId === resourceGroupName || r.resourceGroup === resourceGroupName;
      });
      
      console.log(`📦 Found ${filteredResources.length} resources to fetch metrics for`);
      
      const comprehensiveMetrics = {};
      
      // Process resources in batches to avoid overwhelming the API
      // Use smaller batches and delays to prevent rate limiting
      const batchSize = 3; // Reduced from 5 to 3
      const batchDelay = 2000; // 2 seconds between batches (more aggressive for metrics)
      let processedCount = 0;
      
      for (let i = 0; i < filteredResources.length; i += batchSize) {
        const batch = filteredResources.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;
        const totalBatches = Math.ceil(filteredResources.length / batchSize);
        
        console.log(`🔄 Fetching comprehensive metrics batch ${batchNumber}/${totalBatches} (${batch.length} resources)...`);
        
        await Promise.all(batch.map(async (resource) => {
          try {
            // Fetch comprehensive metrics for this resource
            const metricsResult = await this.getResourceMetrics(resource.id, [], days, true);
            
            if (metricsResult.success && metricsResult.metrics && Object.keys(metricsResult.metrics).length > 0) {
              // Extract and format metrics based on resource type
              const resourceType = resource.type.toLowerCase();
              const metrics = metricsResult.metrics;
              
              const formattedMetrics = {
                resourceId: resource.id,
                resourceName: resource.name,
                resourceType: resource.type,
                period: `Last ${days} days`,
                metrics: metrics
              };
              
              // Extract specific metrics for easier analysis
              if (resourceType.includes('sites')) {
                // Web App metrics (Microsoft.Web/sites)
                formattedMetrics.totalRequests = metrics.Requests?.total || 0;
                formattedMetrics.avgRequestsPerHour = metrics.Requests?.average || 0;
                formattedMetrics.avgResponseTime = metrics.HttpResponseTime?.average || null;
                formattedMetrics.p95ResponseTime = metrics.HttpResponseTime?.p95 || null;
                formattedMetrics.p99ResponseTime = metrics.HttpResponseTime?.p99 || null;
                formattedMetrics.httpStatusCodes = {
                  http2xx: metrics.Http2xx?.total || 0,
                  http3xx: metrics.Http3xx?.total || 0,
                  http4xx: metrics.Http4xx?.total || 0,
                  http5xx: metrics.Http5xx?.total || 0
                };
                formattedMetrics.memoryWorkingSet = metrics.MemoryWorkingSet?.average || null;
                formattedMetrics.activeConnections = metrics.AppConnections?.average || null;
              } else if (resourceType.includes('serverFarms')) {
                // App Service Plan metrics (Microsoft.Web/serverFarms)
                formattedMetrics.avgCpuPercent = metrics.CpuPercentage?.average || null;
                formattedMetrics.maxCpuPercent = metrics.CpuPercentage?.max || null;
                formattedMetrics.avgMemoryPercent = metrics.MemoryPercentage?.average || null;
                formattedMetrics.traffic = {
                  totalBytesReceived: metrics.BytesReceived?.total || 0,
                  totalBytesSent: metrics.BytesSent?.total || 0
                };
              } else if (resourceType.includes('virtualmachines')) {
                // VM metrics (Microsoft.Compute/virtualMachines)
                formattedMetrics.avgCpuPercent = metrics['Percentage CPU']?.average || null;
                formattedMetrics.maxCpuPercent = metrics['Percentage CPU']?.max || null;
                formattedMetrics.avgMemory = metrics['Available Memory Bytes']?.average || null;
                formattedMetrics.networkIn = metrics['Network In Total']?.total || 0;
                formattedMetrics.networkOut = metrics['Network Out Total']?.total || 0;
                formattedMetrics.diskReadRate = metrics['OS Disk Read Bytes/sec']?.average || null;
                formattedMetrics.diskWriteRate = metrics['OS Disk Write Bytes/sec']?.average || null;
              } else if (resourceType.includes('DBforPostgreSQL')) {
                // PostgreSQL Flexible Server metrics
                formattedMetrics.avgCpuPercent = metrics.cpu_percent?.average || null;
                formattedMetrics.maxCpuPercent = metrics.cpu_percent?.max || null;
                formattedMetrics.avgMemoryPercent = metrics.memory_percent?.average || null;
                formattedMetrics.maxMemoryPercent = metrics.memory_percent?.max || null;
                formattedMetrics.activeConnections = metrics.active_connections?.average || null;
                formattedMetrics.storagePercent = metrics.storage_percent?.average || null;
              } else if (resourceType.includes('sql')) {
                // SQL Database metrics
                formattedMetrics.avgCpuPercent = metrics.cpu_percent?.average || null;
                formattedMetrics.maxCpuPercent = metrics.cpu_percent?.max || null;
                formattedMetrics.avgDtuPercent = metrics.dtu_consumption_percent?.average || null;
                formattedMetrics.connections = {
                  successful: metrics.connection_successful?.total || 0,
                  failed: metrics.connection_failed?.total || 0
                };
              } else if (resourceType.includes('storage')) {
                // Storage Account metrics
                formattedMetrics.dataTransfer = {
                  ingress: metrics.Ingress?.total || 0,
                  egress: metrics.Egress?.total || 0
                };
                formattedMetrics.transactions = metrics.Transactions?.total || 0;
              }
              
              comprehensiveMetrics[resource.id] = formattedMetrics;
              
              console.log(`✅ Fetched comprehensive metrics for ${resource.name}: ${Object.keys(metrics).length} metrics`);
            } else {
              console.log(`⚠️ No metrics available for ${resource.name} (${resource.type})`);
            }
          } catch (error) {
            console.error(`❌ Failed to fetch metrics for ${resource.name}:`, error.message);
            // Continue with other resources even if one fails
          }
        }));
        
        processedCount += batch.length;
        
        // Add delay between batches to prevent rate limiting
        if (i + batchSize < filteredResources.length) {
          console.log(`⏳ Waiting ${batchDelay}ms before next metrics batch... (${processedCount}/${filteredResources.length} processed)`);
          await new Promise(resolve => setTimeout(resolve, batchDelay));
        }
      }
      
      console.log(`✅ Comprehensive metrics fetch complete: ${Object.keys(comprehensiveMetrics).length} resources with metrics`);
      return comprehensiveMetrics;
    } catch (error) {
      // Never throw - always return empty object so recommendations can still proceed
      console.error('❌ Failed to get comprehensive resource group metrics:', error.message);
      console.error('⚠️ Returning empty metrics - recommendations will use existing metrics from cost analysis');
      return {};
    }
  }

  /**
   * Get nested resources (databases, etc.) for a resource group
   */
  async getNestedResources(resourceGroupName) {
    try {
      if (!this.isInitialized) {
        await this.initialize();
      }

      if (!this.isInitialized) {
        return [];
      }

      const nestedResources = [];
      const token = await this.getAccessToken();

      // Get SQL servers and their databases
      try {
        // SQL servers require a specific API version (2021-11-01 or later preview)
        const sqlServers = await this.makeAzureRequest(
          `/subscriptions/${this.subscriptionId}/resourceGroups/${resourceGroupName}/providers/Microsoft.Sql/servers`,
          { 'api-version': '2021-11-01' }
        );

        if (sqlServers.value && sqlServers.value.length > 0) {
          for (const server of sqlServers.value) {
            try {
              // Get databases for this server (also requires SQL API version)
              const databases = await this.makeAzureRequest(
                `${server.id}/databases`,
                { 'api-version': '2021-11-01' }
              );

              if (databases.value) {
                databases.value.forEach(db => {
                  nestedResources.push({
                    id: db.id,
                    name: db.name,
                    type: db.type,
                    location: db.location || server.location,
                    resourceGroup: resourceGroupName,
                    properties: db.properties || {},
                    parentResource: server.id,
                    parentName: server.name
                  });
                });
              }
            } catch (dbError) {
              console.log(`⚠️ Could not fetch databases for ${server.name}: ${dbError.message}`);
            }
          }
        }
      } catch (sqlError) {
        console.log(`⚠️ Could not fetch SQL servers: ${sqlError.message}`);
      }

      // Get Storage Account containers (if needed)
      // Get other nested resources as needed

      console.log(`📦 Found ${nestedResources.length} nested resources`);
      return nestedResources;
    } catch (error) {
      console.error('❌ Failed to get nested resources:', error.message);
      return [];
    }
  }

  // Mock methods for fallback
  getMockResourceMetrics(resourceId, metricNames, days) {
    return {
      resourceId,
      period: `Last ${days} days`,
      metrics: {
        'Percentage CPU': {
          average: 25 + Math.random() * 30,
          max: 60 + Math.random() * 30,
          min: 10 + Math.random() * 10,
          dataPoints: []
        },
        'Available Memory Bytes': {
          average: 1024 * 1024 * 1024 * 0.7, // 70% available
          max: 1024 * 1024 * 1024,
          min: 1024 * 1024 * 1024 * 0.5,
          dataPoints: []
        }
      },
      success: true
    };
  }

  getMockResourceConfiguration(resourceId) {
    return {
      success: true,
      configuration: {
        resourceId,
        resourceName: resourceId.split('/').pop(),
        resourceType: 'Microsoft.Web/serverFarms',
        location: 'eastus',
        sku: {
          name: 'B1',
          tier: 'Basic',
          capacity: 1
        },
        properties: {}
      }
    };
  }
}

module.exports = AzureService;
