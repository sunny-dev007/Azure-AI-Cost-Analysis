import React, { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { 
  LayoutDashboard, 
  Server, 
  Menu, 
  X, 
  RefreshCw,
  Cloud,
  Zap,
  Bot
} from 'lucide-react';
import { useAzure } from '../../context/AzureContext';
import { motion, AnimatePresence } from 'framer-motion';

const Layout = ({ children }) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const location = useLocation();
  const { isConnected, refreshData, subscriptionSummary } = useAzure();

  const navigation = [
    { name: 'Dashboard', href: '/dashboard', icon: LayoutDashboard },
    { name: 'AI Agent', href: '/ai-agent', icon: Bot, highlight: true, badge: 'New' },
    { name: 'Resources', href: '/resources', icon: Server },
  ];

  const isActive = (path) => location.pathname === path;

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <header className="bg-white shadow-sm border-b border-gray-200 sticky top-0 z-50">
        <div className="px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16">
            {/* Logo and Brand */}
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 bg-gradient-to-br from-blue-500 to-purple-600 rounded-lg flex items-center justify-center shadow-md">
                <Cloud className="w-6 h-6 text-white" />
              </div>
              <div>
                <h1 className="text-xl font-bold bg-gradient-to-r from-blue-600 to-purple-600 bg-clip-text text-transparent">
                  Azure AI Assistant
                </h1>
                <div className="flex items-center space-x-2 mt-0.5">
                  <div className={`w-1.5 h-1.5 rounded-full ${isConnected ? 'bg-green-500' : 'bg-red-500'}`} />
                  <span className="text-xs font-medium text-gray-600">
                    {isConnected ? 'Connected' : 'Disconnected'}
                  </span>
                </div>
              </div>
            </div>

            {/* Desktop Navigation */}
            <nav className="hidden md:flex items-center space-x-1">
              {navigation.map((item) => {
                const Icon = item.icon;
                const active = isActive(item.href);
                return (
                  <Link
                    key={item.name}
                    to={item.href}
                    className={`flex items-center px-4 py-2 rounded-lg text-sm font-medium transition-all duration-200 ${
                      active 
                        ? 'bg-gradient-to-r from-blue-500 to-purple-600 text-white shadow-md' 
                        : 'text-gray-700 hover:bg-gray-100'
                    } ${item.highlight && !active ? 'bg-gradient-to-r from-blue-50 to-purple-50 border border-blue-200' : ''}`}
                  >
                    <Icon className={`w-4 h-4 mr-2 ${item.highlight && !active ? 'text-blue-600' : ''}`} />
                    {item.name}
                    {item.badge && (
                      <span className={`ml-2 text-xs px-2 py-0.5 rounded-full font-semibold ${
                        active ? 'bg-white text-blue-600' : 'bg-blue-600 text-white'
                      }`}>
                        {item.badge}
                      </span>
                    )}
                  </Link>
                );
              })}
            </nav>

            {/* Right side - Connection info & actions */}
            <div className="hidden md:flex items-center space-x-4">
              {subscriptionSummary && (
                <div className="text-xs text-gray-600 text-right border-l border-gray-200 pl-4">
                  <p className="font-medium">{subscriptionSummary.subscriptionName || 'Azure Subscription'}</p>
                  <p className="font-mono text-xs text-gray-500 truncate max-w-[200px]">
                    {subscriptionSummary.subscriptionId}
                  </p>
                </div>
              )}
              <button
                onClick={refreshData}
                className="p-2 text-gray-600 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                title="Refresh data"
              >
                <RefreshCw className="w-5 h-5" />
              </button>
            </div>

            {/* Mobile menu button */}
            <button
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              className="md:hidden p-2 rounded-lg text-gray-600 hover:bg-gray-100"
            >
              {mobileMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
            </button>
          </div>

          {/* Mobile Navigation Menu */}
          <AnimatePresence>
            {mobileMenuOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                className="md:hidden border-t border-gray-200 overflow-hidden"
              >
                <nav className="py-4 space-y-2">
                  {navigation.map((item) => {
                    const Icon = item.icon;
                    const active = isActive(item.href);
                    return (
                      <Link
                        key={item.name}
                        to={item.href}
                        onClick={() => setMobileMenuOpen(false)}
                        className={`flex items-center px-4 py-3 rounded-lg text-sm font-medium transition-all ${
                          active 
                            ? 'bg-gradient-to-r from-blue-500 to-purple-600 text-white' 
                            : 'text-gray-700 hover:bg-gray-100'
                        } ${item.highlight && !active ? 'bg-gradient-to-r from-blue-50 to-purple-50' : ''}`}
                      >
                        <Icon className={`w-5 h-5 mr-3 ${item.highlight && !active ? 'text-blue-600' : ''}`} />
                        {item.name}
                        {item.badge && (
                          <span className={`ml-auto text-xs px-2 py-1 rounded-full ${
                            active ? 'bg-white text-blue-600' : 'bg-blue-600 text-white'
                          }`}>
                            {item.badge}
                          </span>
                        )}
                      </Link>
                    );
                  })}
                </nav>
                <div className="px-4 py-3 border-t border-gray-200">
                  <button
                    onClick={() => {
                      refreshData();
                      setMobileMenuOpen(false);
                    }}
                    className="flex items-center space-x-2 text-sm text-gray-600 hover:text-blue-600 w-full"
                  >
                    <RefreshCw className="w-4 h-4" />
                    <span>Refresh Data</span>
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </header>

      {/* Main content */}
      <main className="min-h-[calc(100vh-4rem)]">
        {children}
      </main>

      {/* Footer */}
      <footer className="bg-white border-t border-gray-200 py-4">
        <div className="px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-center space-x-2 text-sm text-gray-500">
            <Zap className="w-4 h-4" />
            <span>Powered by Azure OpenAI</span>
          </div>
        </div>
      </footer>
    </div>
  );
};

export default Layout;
